import { randomUUID } from "node:crypto";
import {
  CURATED_FOLDER_ICONS,
  SCHEMA_VERSION,
  SessionSkillIdsSchema,
  type Task,
} from "@mars/contracts";
import type { RuntimeBotSessions } from "@mars/execution";
import { isQuarantined } from "@mars/skills";
import type { DurableTaskStore } from "@mars/tasks";
import { internalContext } from "./host-shared";
import type { Approvals, SelectableModels, StartParams } from "./protocol";
import { WorkbenchError } from "./server";
import type { WorkbenchSkillOutcomes, WorkbenchSkills } from "./skills-context";

export function botSessionTools(options: {
  parent: Task;
  store: DurableTaskStore;
  approvals: Approvals;
  deadline(): number;
  modelCatalog(): SelectableModels;
  skills: WorkbenchSkills | undefined;
  skillOutcomes: WorkbenchSkillOutcomes | undefined;
  start(
    context: ReturnType<typeof internalContext>,
    params: StartParams,
  ): Promise<Task>;
  completion(taskId: string): Promise<void> | undefined;
}): RuntimeBotSessions {
  const { parent, store } = options;
  const context = () => internalContext(parent.scope);
  const owner =
    parent.created_by_kind === "bot" ? parent.created_by_bot_id : undefined;
  const ownedFolder = async (botId: string, folderId: string) => {
    const folders = await store.listFolders(context(), botId);
    const folder = folders.find((entry) => entry.folder_id === folderId);
    if (!folder) throw new WorkbenchError("not_found");
    return folder;
  };
  const visibleSkills = async () => {
    if (!options.approvals.read || !options.skills) return [];
    const stats = await options.skillOutcomes?.stats();
    return (await options.skills.list())
      .filter(
        (skill) =>
          skill.status !== "archived" && !isQuarantined(stats?.get(skill.name)),
      )
      .map((skill) => ({ skill_id: skill.name, status: skill.status }));
  };
  return {
    async catalog() {
      const catalog = options.modelCatalog();
      return {
        default_model_id: catalog.default_model_id,
        models: catalog.models
          .filter((model) => model.eligible && !model.is_paid)
          .slice(0, 50),
        skills: (await visibleSkills()).slice(0, 100),
        folder_icons: CURATED_FOLDER_ICONS,
      };
    },
    async create(input) {
      const botId = owner;
      if (!botId || (input.bot_id !== undefined && input.bot_id !== botId))
        throw new WorkbenchError("forbidden");
      if (input.model_id) {
        const model = options
          .modelCatalog()
          .models.find(({ model_id }) => model_id === input.model_id);
        if (model?.is_paid) throw new WorkbenchError("forbidden");
        if (!model?.eligible) throw new WorkbenchError("model_unavailable");
      }
      let skillIds = input.skill_ids;
      if (input.skill_ids?.length || input.inherit_parent_skills) {
        if (!options.approvals.read) throw new WorkbenchError("forbidden");
        const names = new Set(
          (await visibleSkills()).map(({ skill_id }) => skill_id),
        );
        if (input.skill_ids?.some((id) => !names.has(id)))
          throw new WorkbenchError("invalid_request");
        if (input.inherit_parent_skills && parent.requested_skill_ids) {
          const inherited = parent.requested_skill_ids.filter((id) =>
            names.has(id),
          );
          const merged = SessionSkillIdsSchema.safeParse([
            ...new Set([...inherited, ...(input.skill_ids ?? [])]),
          ]);
          if (!merged.success) throw new WorkbenchError("invalid_request");
          skillIds = merged.data;
        } else if (input.inherit_parent_skills) {
          skillIds = input.skill_ids?.length
            ? [...new Set([...input.skill_ids, ...names])].slice(0, 32)
            : undefined;
        }
      }
      const folder = input.folder_id
        ? await ownedFolder(botId, input.folder_id)
        : input.folder_name
          ? await store.createFolder(
              context(),
              { bot_id: botId, name: input.folder_name },
              { reuseName: true },
            )
          : undefined;
      const id = randomUUID();
      const tokens = Math.max(
        1,
        Math.min(12_000, Math.floor(parent.budget.max_tokens / 4)),
      );
      const task = await store.create(context(), {
        schema_version: SCHEMA_VERSION,
        task_id: id,
        session_id: id,
        scope: parent.scope,
        title: input.title,
        request: input.prompt,
        acceptance_criteria: [input.title],
        budget: {
          max_tokens: tokens,
          max_usd: 0,
          max_duration_ms: Math.max(
            1,
            Math.min(120_000, options.deadline() - Date.now()),
          ),
          max_depth: Math.max(0, parent.budget.max_depth - 1),
          max_concurrency: 1,
        },
        status: "pending",
        revision: 0,
        specialist_revision: null,
        artifacts: [],
        created_by_kind: "bot",
        created_by_bot_id: botId,
        ...(folder ? { folder_id: folder.folder_id } : {}),
        ...(input.model_id ? { requested_model_id: input.model_id } : {}),
        ...(skillIds ? { requested_skill_ids: skillIds } : {}),
      });
      if (!input.start) return { task_id: id, status: task.status };
      const modelId = input.model_id ?? options.modelCatalog().default_model_id;
      if (!modelId)
        return {
          task_id: id,
          status: task.status,
          start_error: "model_unavailable",
        };
      // Debit the parent’s durable ledger for the full child allowance.
      if (
        !store.reserveBudget ||
        !store.acquireSlot ||
        !store.releaseSlot ||
        parent.budget.max_depth <= 0 ||
        Date.now() >= options.deadline()
      )
        return {
          task_id: id,
          status: task.status,
          start_error: "Parent session budget unavailable",
        };
      const slotKey = `bot-session:${id}`;
      const now = Date.now();
      if (
        !(await store.acquireSlot(context(), parent.task_id, slotKey, {
          now,
          expiresAt:
            Math.max(now, options.deadline()) + task.budget.max_duration_ms,
        }))
      )
        return {
          task_id: id,
          status: task.status,
          start_error: "Parent session concurrency unavailable",
        };
      const release = store.releaseSlot.bind(
        store,
        context(),
        parent.task_id,
        slotKey,
      );
      let completion: Promise<void> | undefined;
      try {
        await store.reserveBudget(context(), parent.task_id, slotKey, {
          tokens,
          usd: 0,
        });
        const started = await options.start(context(), {
          task_id: id,
          expected_revision: 0,
          model_id: modelId,
          approvals: {
            read: options.approvals.read,
            write: false,
            execute: false,
          },
        });
        completion = options.completion(id);
        return { task_id: id, status: started.status };
      } catch (error) {
        const latest = await store.inspect(context(), id);
        return {
          task_id: id,
          status: latest.status,
          start_error:
            error instanceof WorkbenchError ? error.code : "unavailable",
        };
      } finally {
        if (completion) void completion.finally(release).catch(() => undefined);
        else await release().catch(() => undefined);
      }
    },
    async folders(input) {
      if (!owner) throw new WorkbenchError("forbidden");
      switch (input.action) {
        case "list":
          return store.listFolders(context(), owner);
        case "create": {
          const { action: _action, ...fields } = input;
          return store.createFolder(context(), { ...fields, bot_id: owner });
        }
        case "reorder":
          return store.reorderFolders(context(), owner, input.folder_ids);
        case "move_session": {
          const task = await store.inspect(context(), input.task_id);
          if (
            task.created_by_kind !== "bot" ||
            task.created_by_bot_id !== owner
          )
            throw new WorkbenchError("not_found");
          const updated = await store.assignTaskFolder(
            context(),
            input.task_id,
            input.folder_id,
          );
          return { task_id: updated.task_id, folder_id: updated.folder_id };
        }
        case "rename":
        case "set_icon":
        case "delete": {
          const folder = await ownedFolder(owner, input.folder_id);
          if (input.action === "delete") {
            await store.deleteFolder(context(), folder.folder_id);
            return { deleted: true };
          }
          return store.updateFolder(
            context(),
            folder.folder_id,
            input.action === "rename"
              ? { name: input.name }
              : { icon: input.icon },
          );
        }
      }
    },
  };
}
