import { createHash, timingSafeEqual } from "node:crypto";
import {
  type ArtifactRef,
  type ChatUiMoldActor,
  type ChatUiMoldPatch,
  type ChatUiMoldRecord,
  ChatUiMoldRecordSchema,
  type ChatUiMoldScopeKind,
  type CheckpointRef,
  type CreateSessionFolder,
  type JournalResult,
  JournalResultSchema,
  type PatchExport,
  PatchExportSchema,
  type RequestContext,
  type ReviewVerificationView,
  ReviewVerificationViewSchema,
  type Scope,
  ScopeSchema,
  type SessionFolder,
  SessionFolderSchema,
  type Task,
  TaskSchema,
  type UpdateSessionFolder,
  VerificationViewSchema,
  type WorkspaceRef,
} from "@mars/contracts";
import { ExecutionRuntimeLoadError } from "@mars/execution/preflight";
import { z } from "zod";
import {
  type ActivityEvent,
  ActivityEventSchema,
  type ArtifactData,
  ArtifactDataSchema,
  type ChangesResult,
  ChangesResultSchema,
  CheckpointRefSchema,
  type CombineParams,
  type CreateOptions,
  type DescribeOptions,
  type DescribeResult,
  DescribeResultSchema,
  type DiffResult,
  DiffResultSchema,
  type EvidenceResult,
  EvidenceResultSchema,
  type ExportParams,
  type GitHandoffParams,
  type GitHandoffResult,
  GitHandoffResultSchema,
  type InspectResult,
  InspectResultSchema,
  type MemoryProposalAcceptParams,
  type MemoryProposalListParams,
  type MemoryProposalRejectParams,
  type MemoryProposalRevertParams,
  type MemoryProposalView,
  MemoryProposalViewSchema,
  type RpcRequest,
  RpcRequestSchema,
  type SelectableModels,
  SelectableModelsSchema,
  type SkillProposalAcceptParams,
  type SkillProposalListParams,
  type SkillProposalRejectParams,
  type SkillProposalView,
  SkillProposalViewSchema,
  type SkillReviewUndoParams,
  type SkillReviewUndoResult,
  SkillReviewUndoResultSchema,
  type SkillView,
  SkillViewSchema,
  type StartParams,
  WorkspaceRefSchema,
} from "./protocol";

export interface WorkbenchOperations {
  readonly scope: Scope;
  describe(options?: DescribeOptions): Promise<DescribeResult>;
  create(
    context: RequestContext,
    task: Task,
    options?: CreateOptions,
  ): Promise<Task>;
  list(context: RequestContext): Promise<Task[]>;
  listModels?(context: RequestContext): Promise<SelectableModels>;
  listFolders?(
    context: RequestContext,
    botId?: string,
  ): Promise<SessionFolder[]>;
  createFolder?(
    context: RequestContext,
    input: CreateSessionFolder,
  ): Promise<SessionFolder>;
  updateFolder?(
    context: RequestContext,
    folderId: string,
    patch: UpdateSessionFolder,
  ): Promise<SessionFolder>;
  reorderFolders?(
    context: RequestContext,
    botId: string,
    ids: string[],
  ): Promise<SessionFolder[]>;
  deleteFolder?(context: RequestContext, folderId: string): Promise<void>;
  assignTaskFolder?(
    context: RequestContext,
    taskId: string,
    folderId: string | null,
  ): Promise<Task>;
  getChatUiMold?(
    context: RequestContext,
    scopeKind: ChatUiMoldScopeKind,
    scopeId: string,
  ): Promise<ChatUiMoldRecord>;
  updateChatUiMold?(
    context: RequestContext,
    scopeKind: ChatUiMoldScopeKind,
    scopeId: string,
    patch: ChatUiMoldPatch,
    actor: ChatUiMoldActor,
  ): Promise<ChatUiMoldRecord>;
  undoChatUiMold?(
    context: RequestContext,
    scopeKind: ChatUiMoldScopeKind,
    scopeId: string,
  ): Promise<ChatUiMoldRecord>;
  resetChatUiMold?(
    context: RequestContext,
    scopeKind: ChatUiMoldScopeKind,
    scopeId: string,
    actor: ChatUiMoldActor,
  ): Promise<ChatUiMoldRecord>;
  inspect(
    context: RequestContext,
    taskId: string,
    includeContextMap?: boolean,
  ): Promise<InspectResult>;
  journal?(
    context: RequestContext,
    taskId: string,
    entryIds: string[],
  ): Promise<JournalResult>;
  start(context: RequestContext, params: StartParams): Promise<Task>;
  resume(
    context: RequestContext,
    taskId: string,
    revision: number,
    reviewedInterruption?: true,
  ): Promise<Task>;
  steer(
    context: RequestContext,
    taskId: string,
    instruction: string,
  ): Promise<void>;
  cancel(context: RequestContext, taskId: string): Promise<void>;
  /** Earliest events after cursor, in order; callers resume from the last returned id. */
  events(
    context: RequestContext,
    taskId: string,
    cursor?: string,
    includePayloads?: boolean,
  ): Promise<ActivityEvent[]>;
  artifact(
    context: RequestContext,
    taskId: string,
    ref: ArtifactRef,
  ): Promise<ArtifactData>;
  diff(context: RequestContext, taskId: string): Promise<DiffResult>;
  changes?(context: RequestContext, taskId: string): Promise<ChangesResult>;
  combine?(context: RequestContext, params: CombineParams): Promise<Task>;
  evidence(
    context: RequestContext,
    taskId: string,
    includeHostVerification?: boolean,
  ): Promise<EvidenceResult>;
  checkpoint(context: RequestContext, taskId: string): Promise<CheckpointRef>;
  /** The host-owned verification verdict for the task's current candidate revision. */
  verification(
    context: RequestContext,
    taskId: string,
    includeCheckLogs?: boolean,
  ): Promise<ReviewVerificationView>;
  /** The exact candidate patch, bound to the expected revision and patch bytes. */
  export(context: RequestContext, params: ExportParams): Promise<PatchExport>;
  gitHandoff?(
    context: RequestContext,
    params: GitHandoffParams,
  ): Promise<GitHandoffResult>;
  restore(
    context: RequestContext,
    taskId: string,
    checkpointId: string,
    revision: string,
  ): Promise<WorkspaceRef>;
  /** Durable memory proposals in the caller's scope; absent when the host has no memory owner. */
  memoryProposals?(
    context: RequestContext,
    params: MemoryProposalListParams,
  ): Promise<MemoryProposalView[]>;
  acceptMemoryProposal?(
    context: RequestContext,
    params: MemoryProposalAcceptParams,
  ): Promise<MemoryProposalView>;
  rejectMemoryProposal?(
    context: RequestContext,
    params: MemoryProposalRejectParams,
  ): Promise<MemoryProposalView>;
  /** Learned skills with their verified-outcome evidence; absent when the host has no skill store. */
  skills?(context: RequestContext): Promise<SkillView[]>;
  skillProposals?(
    context: RequestContext,
    params: SkillProposalListParams,
  ): Promise<SkillProposalView[]>;
  /** Proposals that write skill instructions need a passing held-out gate verdict or a recorded reason. */
  acceptSkillProposal?(
    context: RequestContext,
    params: SkillProposalAcceptParams,
  ): Promise<SkillProposalView>;
  rejectSkillProposal?(
    context: RequestContext,
    params: SkillProposalRejectParams,
  ): Promise<SkillProposalView>;
  undoSkillReview?(
    context: RequestContext,
    params: SkillReviewUndoParams,
  ): Promise<SkillReviewUndoResult>;
  /** Restores what an accepted proposal changed, fenced on the scope's current memory revision. */
  revertMemoryProposal?(
    context: RequestContext,
    params: MemoryProposalRevertParams,
  ): Promise<MemoryProposalView>;
}

const memoryProposalList = z.array(MemoryProposalViewSchema).max(10_000);
const skillList = z.array(SkillViewSchema).max(10_000);
const skillProposalList = z.array(SkillProposalViewSchema).max(10_000);

export interface WorkbenchServerOptions {
  api: WorkbenchOperations;
  token: string;
  port?: number;
}

export type RpcErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "patch_round_trip_failed"
  | "unavailable"
  | "runtime_unavailable"
  | "model_unavailable"
  | "too_large"
  | "internal_error";
const errors: Record<RpcErrorCode, { status: number; message: string }> = {
  invalid_request: { status: 400, message: "Invalid workbench request." },
  unauthorized: {
    status: 401,
    message: "A valid workbench token is required.",
  },
  forbidden: {
    status: 403,
    message: "The workbench request is not permitted.",
  },
  not_found: { status: 404, message: "Workbench resource not found." },
  conflict: {
    status: 409,
    message: "Workbench revision or execution conflict.",
  },
  patch_round_trip_failed: {
    status: 409,
    message: "The patch could not be reconstructed from the task baseline.",
  },
  unavailable: { status: 503, message: "Workbench execution is unavailable." },
  runtime_unavailable: {
    status: 503,
    message:
      "Could not load the execution runtime. Retry the task. If this persists, restart the workbench.",
  },
  model_unavailable: {
    status: 503,
    message:
      "No eligible configured model. Configure a tool-capable free model and its credential, then retry. Paid models require explicit selection and authorization.",
  },
  too_large: {
    status: 413,
    message: "Workbench payload exceeds the size limit.",
  },
  internal_error: { status: 500, message: "Workbench operation failed." },
};
export class WorkbenchError extends Error {
  constructor(readonly code: RpcErrorCode) {
    super(errors[code].message);
    this.name = "WorkbenchError";
  }
}

export const DEFAULT_WORKBENCH_PORT = 7331;
const MAX_REQUEST_BYTES = 512 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_PAGE_EVENTS = 1000;
const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const taskList = z.array(TaskSchema).max(10_000);
/** Session metadata is opt-in so legacy strict-schema clients keep working. */
function stripSessionMetadata<T extends Task>(task: T) {
  const {
    recovery: _recovery,
    created_by_kind: _kind,
    created_by_bot_id: _bot,
    folder_id: _folder,
    requested_model_id: _model,
    requested_skill_ids: _skills,
    title: _title,
    updated_at: _updated,
    ...legacy
  } = task;
  return legacy;
}
const eventList = z.array(ActivityEventSchema).max(10_000);
const digest = (value: string) => createHash("sha256").update(value).digest();

function eventPage(events: ActivityEvent[]): ActivityEvent[] {
  if (!Array.isArray(events)) throw new WorkbenchError("internal_error");
  const page: ActivityEvent[] = [];
  let bytes = Buffer.byteLength('{"result":[]}');
  for (const value of events) {
    if (page.length >= MAX_EVENT_PAGE_EVENTS) break;
    const event = ActivityEventSchema.parse(value);
    const size =
      Buffer.byteLength(JSON.stringify(event)) + (page.length ? 1 : 0);
    if (bytes + size > MAX_RESPONSE_BYTES) {
      if (page.length === 0) throw new WorkbenchError("too_large");
      break;
    }
    page.push(event);
    bytes += size;
  }
  return page;
}

function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.owner_id === b.owner_id &&
    a.project_id === b.project_id &&
    a.workspace_id === b.workspace_id
  );
}

function responseError(code: RpcErrorCode): Response {
  const detail = errors[code];
  return Response.json(
    { error: { code, message: detail.message } },
    { status: detail.status, headers },
  );
}

function errorCode(error: unknown): RpcErrorCode {
  if (error instanceof WorkbenchError) return error.code;
  if (error instanceof ExecutionRuntimeLoadError) return "runtime_unavailable";
  if (error instanceof Error && "code" in error) {
    switch (error.code) {
      case "stale_revision":
      case "revision_conflict":
      case "conflict":
      case "invalid_transition":
        return "conflict";
      case "workspace_modified":
        return "conflict";
      case "not_found":
        return "not_found";
      case "unsafe_path":
      case "policy":
      case "permission_denied":
      case "scope_denied":
        return "forbidden";
      case "invalid_input":
      case "unknown_cursor":
        return "invalid_request";
    }
  }
  return "internal_error";
}

async function dispatch(
  api: WorkbenchOperations,
  request: RpcRequest,
): Promise<unknown> {
  if (request.method === "workbench.describe")
    return DescribeResultSchema.parse(await api.describe(request.params));
  const context = request.context;
  switch (request.method) {
    case "tasks.create": {
      const {
        task,
        launch_key,
        created_by_kind,
        created_by_bot_id,
        folder_id,
        model_id,
        skill_ids,
      } = request.params;
      const merged = TaskSchema.parse({
        ...task,
        ...(created_by_kind === undefined ? {} : { created_by_kind }),
        ...(created_by_bot_id === undefined ? {} : { created_by_bot_id }),
        ...(folder_id === undefined ? {} : { folder_id }),
        ...(model_id === undefined ? {} : { requested_model_id: model_id }),
        ...(skill_ids === undefined ? {} : { requested_skill_ids: skill_ids }),
      });
      return TaskSchema.parse(
        launch_key === undefined
          ? await api.create(context, merged)
          : await api.create(context, merged, { launch_key }),
      );
    }
    case "models.list":
      if (!api.listModels) throw new WorkbenchError("unavailable");
      return SelectableModelsSchema.parse(await api.listModels(context));
    case "folders.list":
      if (!api.listFolders) throw new WorkbenchError("unavailable");
      return z
        .array(SessionFolderSchema)
        .parse(await api.listFolders(context, request.params.bot_id));
    case "folders.create":
      if (!api.createFolder) throw new WorkbenchError("unavailable");
      return SessionFolderSchema.parse(
        await api.createFolder(context, request.params),
      );
    case "folders.update": {
      if (!api.updateFolder) throw new WorkbenchError("unavailable");
      const { folder_id, ...patch } = request.params;
      return SessionFolderSchema.parse(
        await api.updateFolder(context, folder_id, patch),
      );
    }
    case "folders.reorder":
      if (!api.reorderFolders) throw new WorkbenchError("unavailable");
      return z
        .array(SessionFolderSchema)
        .parse(
          await api.reorderFolders(
            context,
            request.params.bot_id,
            request.params.folder_ids,
          ),
        );
    case "folders.delete":
      if (!api.deleteFolder) throw new WorkbenchError("unavailable");
      await api.deleteFolder(context, request.params.folder_id);
      return { deleted: true };
    case "folders.assign_session":
      if (!api.assignTaskFolder) throw new WorkbenchError("unavailable");
      return TaskSchema.parse(
        await api.assignTaskFolder(
          context,
          request.params.task_id,
          request.params.folder_id,
        ),
      );
    case "chatUiMold.get": {
      if (!api.getChatUiMold) throw new WorkbenchError("unavailable");
      const { scope_kind, scope_id } = request.params;
      return ChatUiMoldRecordSchema.parse(
        await api.getChatUiMold(context, scope_kind, scope_id),
      );
    }
    case "chatUiMold.update": {
      if (!api.updateChatUiMold) throw new WorkbenchError("unavailable");
      const { scope_kind, scope_id, patch, actor = "user" } = request.params;
      return ChatUiMoldRecordSchema.parse(
        await api.updateChatUiMold(context, scope_kind, scope_id, patch, actor),
      );
    }
    case "chatUiMold.undo": {
      if (!api.undoChatUiMold) throw new WorkbenchError("unavailable");
      const { scope_kind, scope_id } = request.params;
      return ChatUiMoldRecordSchema.parse(
        await api.undoChatUiMold(context, scope_kind, scope_id),
      );
    }
    case "chatUiMold.reset": {
      if (!api.resetChatUiMold) throw new WorkbenchError("unavailable");
      const { scope_kind, scope_id, actor = "user" } = request.params;
      return ChatUiMoldRecordSchema.parse(
        await api.resetChatUiMold(context, scope_kind, scope_id, actor),
      );
    }
    case "tasks.list": {
      const tasks = taskList.parse(await api.list(context));
      if (request.params.include_session_metadata) return tasks;
      return tasks.map(stripSessionMetadata);
    }
    case "tasks.inspect": {
      const inspected = InspectResultSchema.parse(
        await api.inspect(
          context,
          request.params.task_id,
          request.params.include_context_map,
        ),
      );
      if (request.params.include_session_metadata) return inspected;
      return stripSessionMetadata(inspected);
    }
    case "tasks.journal":
      if (!api.journal) throw new WorkbenchError("unavailable");
      return JournalResultSchema.parse(
        await api.journal(
          context,
          request.params.task_id,
          request.params.entry_ids,
        ),
      );
    case "tasks.start":
      return TaskSchema.parse(await api.start(context, request.params));
    case "tasks.resume":
      return TaskSchema.parse(
        await api.resume(
          context,
          request.params.task_id,
          request.params.expected_revision,
          request.params.reviewed_interruption,
        ),
      );
    case "tasks.steer":
      await api.steer(
        context,
        request.params.task_id,
        request.params.instruction,
      );
      return null;
    case "tasks.cancel":
      await api.cancel(context, request.params.task_id);
      return null;
    case "tasks.events":
      return eventPage(
        await api.events(
          context,
          request.params.task_id,
          request.params.after_event_id,
          request.params.include_payloads,
        ),
      );
    case "tasks.artifact":
      return ArtifactDataSchema.parse(
        await api.artifact(
          context,
          request.params.task_id,
          request.params.artifact,
        ),
      );
    case "tasks.diff":
      return DiffResultSchema.parse(
        await api.diff(context, request.params.task_id),
      );
    case "tasks.changes":
      if (!api.changes) throw new WorkbenchError("unavailable");
      return ChangesResultSchema.parse(
        await api.changes(context, request.params.task_id),
      );
    case "tasks.combine":
      if (!api.combine) throw new WorkbenchError("unavailable");
      return TaskSchema.parse(await api.combine(context, request.params));
    case "tasks.evidence":
      return EvidenceResultSchema.parse(
        await api.evidence(
          context,
          request.params.task_id,
          request.params.include_host_verification === true,
        ),
      );
    case "tasks.checkpoint":
      return CheckpointRefSchema.parse(
        await api.checkpoint(context, request.params.task_id),
      );
    case "tasks.verification": {
      const includeCheckLogs = request.params.include_check_logs === true;
      const view = await api.verification(
        context,
        request.params.task_id,
        includeCheckLogs,
      );
      return includeCheckLogs
        ? ReviewVerificationViewSchema.parse(view)
        : VerificationViewSchema.parse(view);
    }
    case "tasks.export":
      return PatchExportSchema.parse(await api.export(context, request.params));
    case "tasks.gitHandoff":
      if (!api.gitHandoff) throw new WorkbenchError("unavailable");
      return GitHandoffResultSchema.parse(
        await api.gitHandoff(context, request.params),
      );
    case "tasks.restore":
      return WorkspaceRefSchema.parse(
        await api.restore(
          context,
          request.params.task_id,
          request.params.checkpoint_id,
          request.params.expected_revision,
        ),
      );
    case "memory.proposals.list":
      if (!api.memoryProposals) throw new WorkbenchError("unavailable");
      return memoryProposalList.parse(
        await api.memoryProposals(context, request.params),
      );
    case "memory.proposals.accept":
      if (!api.acceptMemoryProposal) throw new WorkbenchError("unavailable");
      return MemoryProposalViewSchema.parse(
        await api.acceptMemoryProposal(context, request.params),
      );
    case "memory.proposals.reject":
      if (!api.rejectMemoryProposal) throw new WorkbenchError("unavailable");
      return MemoryProposalViewSchema.parse(
        await api.rejectMemoryProposal(context, request.params),
      );
    case "memory.proposals.revert":
      if (!api.revertMemoryProposal) throw new WorkbenchError("unavailable");
      return MemoryProposalViewSchema.parse(
        await api.revertMemoryProposal(context, request.params),
      );
    case "skills.list":
      if (!api.skills) throw new WorkbenchError("unavailable");
      return skillList.parse(await api.skills(context));
    case "skills.proposals.list":
      if (!api.skillProposals) throw new WorkbenchError("unavailable");
      return skillProposalList.parse(
        await api.skillProposals(context, request.params),
      );
    case "skills.proposals.accept":
      if (!api.acceptSkillProposal) throw new WorkbenchError("unavailable");
      return SkillProposalViewSchema.parse(
        await api.acceptSkillProposal(context, request.params),
      );
    case "skills.proposals.reject":
      if (!api.rejectSkillProposal) throw new WorkbenchError("unavailable");
      return SkillProposalViewSchema.parse(
        await api.rejectSkillProposal(context, request.params),
      );
    case "skills.reviews.undo":
      if (!api.undoSkillReview) throw new WorkbenchError("unavailable");
      return SkillReviewUndoResultSchema.parse(
        await api.undoSkillReview(context, request.params),
      );
  }
}

function validateResult(request: RpcRequest, result: unknown, scope: Scope) {
  const invalid = () => {
    throw new WorkbenchError("internal_error");
  };
  if (request.method === "workbench.describe") {
    if (!sameScope(DescribeResultSchema.parse(result).scope, scope)) invalid();
  } else if (request.method === "tasks.list") {
    const seen = new Set<string>();
    for (const task of taskList.parse(result)) {
      if (!sameScope(task.scope, scope) || seen.has(task.task_id)) invalid();
      seen.add(task.task_id);
    }
  } else if (request.method === "tasks.changes") {
    if (ChangesResultSchema.parse(result).task_id !== request.params.task_id)
      invalid();
  } else if (request.method === "tasks.combine") {
    const task = TaskSchema.parse(result);
    if (
      !sameScope(task.scope, scope) ||
      (task.status !== "running" && task.status !== "completed") ||
      request.params.sources.some((source) => source.task_id === task.task_id)
    )
      invalid();
  } else if (request.method === "tasks.journal") {
    const ids = new Set(request.params.entry_ids);
    const found = new Set<string>();
    for (const entry of JournalResultSchema.parse(result)) {
      if (!ids.has(entry.entry_id)) invalid();
      found.add(entry.entry_id);
    }
    if (found.size !== ids.size) invalid();
  } else if (request.method === "tasks.events") {
    const seen = new Set<string>();
    for (const event of eventList.parse(result)) {
      if (
        (event.inline_payload !== undefined &&
          !request.params.include_payloads) ||
        !sameScope(event.scope, scope) ||
        event.task_id !== request.params.task_id ||
        event.event_id === request.params.after_event_id ||
        seen.has(event.event_id)
      )
        invalid();
      seen.add(event.event_id);
    }
  } else if (
    request.method === "tasks.create" ||
    request.method === "folders.assign_session" ||
    request.method === "tasks.inspect" ||
    request.method === "tasks.start" ||
    request.method === "tasks.resume"
  ) {
    const task =
      request.method === "tasks.inspect"
        ? InspectResultSchema.parse(result)
        : TaskSchema.parse(result);
    const taskId =
      request.method === "tasks.create"
        ? request.params.task.task_id
        : request.params.task_id;
    if (
      !sameScope(task.scope, scope) ||
      task.task_id !== taskId ||
      (request.method === "tasks.create" &&
        task.session_id !== request.params.task.session_id)
    )
      invalid();
  } else if (
    request.method === "chatUiMold.get" ||
    request.method === "chatUiMold.update" ||
    request.method === "chatUiMold.undo" ||
    request.method === "chatUiMold.reset"
  ) {
    const record = ChatUiMoldRecordSchema.parse(result);
    if (
      record.scope_kind !== request.params.scope_kind ||
      record.scope_id !== request.params.scope_id
    )
      invalid();
  } else if (request.method === "memory.proposals.list") {
    const seen = new Set<string>();
    for (const proposal of memoryProposalList.parse(result)) {
      if (
        !sameScope(proposal.scope, scope) ||
        seen.has(proposal.proposal_id) ||
        (request.params.status !== undefined &&
          proposal.status !== request.params.status) ||
        (request.params.task_id !== undefined &&
          proposal.task_id !== request.params.task_id)
      )
        invalid();
      seen.add(proposal.proposal_id);
    }
  } else if (
    request.method === "memory.proposals.accept" ||
    request.method === "memory.proposals.reject" ||
    request.method === "memory.proposals.revert"
  ) {
    const proposal = MemoryProposalViewSchema.parse(result);
    const status = {
      "memory.proposals.accept": "accepted",
      "memory.proposals.reject": "rejected",
      "memory.proposals.revert": "reverted",
    }[request.method];
    if (
      !sameScope(proposal.scope, scope) ||
      proposal.proposal_id !== request.params.proposal_id ||
      proposal.status !== status
    )
      invalid();
  } else if (request.method === "skills.list") {
    const names = skillList.parse(result).map((skill) => skill.name);
    if (new Set(names).size !== names.length) invalid();
  } else if (request.method === "skills.proposals.list") {
    const seen = new Set<string>();
    for (const proposal of skillProposalList.parse(result)) {
      if (
        seen.has(proposal.proposal_id) ||
        (request.params.status !== undefined &&
          proposal.status !== request.params.status)
      )
        invalid();
      seen.add(proposal.proposal_id);
    }
  } else if (
    request.method === "skills.proposals.accept" ||
    request.method === "skills.proposals.reject"
  ) {
    const proposal = SkillProposalViewSchema.parse(result);
    const status =
      request.method === "skills.proposals.accept" ? "accepted" : "rejected";
    if (
      proposal.proposal_id !== request.params.proposal_id ||
      proposal.status !== status
    )
      invalid();
  }
}

export function serveWorkbench(options: WorkbenchServerOptions) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(options.token))
    throw new Error(
      "Workbench requires a random URL-safe token of at least 32 characters.",
    );
  const tokenHash = digest(`Bearer ${options.token}`);
  const scope = ScopeSchema.parse(options.api.scope);
  const port = options.port ?? DEFAULT_WORKBENCH_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error("Invalid workbench port.");
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (
        !["127.0.0.1", "localhost"].includes(url.hostname) ||
        Number(url.port || 80) !== server.port ||
        request.headers.has("origin")
      )
        return responseError("forbidden");
      if (request.method !== "POST" || url.pathname !== "/v1/rpc" || url.search)
        return responseError("not_found");
      const auth = request.headers.get("authorization") ?? "";
      if (auth.length > 300 || !timingSafeEqual(digest(auth), tokenHash))
        return responseError("unauthorized");
      if (
        request.headers
          .get("content-type")
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase() !== "application/json"
      )
        return responseError("invalid_request");
      try {
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > MAX_REQUEST_BYTES)
          return responseError("too_large");
        let raw: unknown;
        try {
          raw = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          );
        } catch {
          return responseError("invalid_request");
        }
        const parsed = RpcRequestSchema.safeParse(raw);
        if (!parsed.success) return responseError("invalid_request");
        if (parsed.data.method !== "workbench.describe") {
          if (!sameScope(parsed.data.context.scope, scope))
            return responseError("forbidden");
          if (parsed.data.method === "tasks.create") {
            const task = parsed.data.params.task;
            if (!sameScope(task.scope, scope))
              return responseError("forbidden");
            if (
              task.status !== "pending" ||
              task.revision !== 0 ||
              task.artifacts.length ||
              task.specialist_revision !== null
            )
              return responseError("invalid_request");
          }
        }
        if (
          parsed.data.method === "tasks.gitHandoff" ||
          parsed.data.method === "tasks.combine" ||
          parsed.data.method === "tasks.changes"
        )
          server.timeout(request, 120);
        const result = await dispatch(options.api, parsed.data);
        validateResult(parsed.data, result, scope);
        const body = JSON.stringify({ result });
        if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES)
          return responseError("too_large");
        return new Response(body, { headers });
      } catch (error) {
        return responseError(errorCode(error));
      }
    },
    error() {
      return responseError("internal_error");
    },
  });
}
