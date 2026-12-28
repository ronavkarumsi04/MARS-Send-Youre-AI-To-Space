import {
  ChatUiMoldRecordSchema,
  JournalResultSchema,
  PatchExportSchema,
  ReviewVerificationViewSchema,
  SessionFolderSchema,
  TaskSchema,
} from "@mars/contracts";
import { z } from "zod";
import {
  ActivityEventSchema,
  ArtifactDataSchema,
  ChangesResultSchema,
  DescribeResultSchema,
  DiffResultSchema,
  EvidenceResultSchema,
  ExportParamsSchema,
  GitHandoffResultSchema,
  InspectResultSchema,
  RpcRequestSchema,
  SelectableModelsSchema,
  SkillViewSchema,
} from "../../../../packages/workbench/src/protocol";
import type { BridgeMethod } from "../shared/methods";

export const RendererExportParamsSchema = ExportParamsSchema.omit({
  review_destination: true,
});

type RpcRequest = z.infer<typeof RpcRequestSchema>;
type ParamsByMethod = {
  [M in BridgeMethod]: z.ZodType<Extract<RpcRequest, { method: M }>["params"]>;
};

const requestParams = new Map(
  RpcRequestSchema.options.map((option) => [
    option.shape.method.value,
    option.shape.params,
  ]),
);

function paramsSchema<M extends BridgeMethod>(method: M): ParamsByMethod[M] {
  const schema = requestParams.get(method);
  if (!schema) throw new Error(`Missing RPC params schema for ${method}.`);
  return schema as unknown as ParamsByMethod[M];
}

export const ParamsSchema = {
  "workbench.describe": paramsSchema("workbench.describe"),
  "tasks.list": paramsSchema("tasks.list"),
  "tasks.inspect": paramsSchema("tasks.inspect"),
  "tasks.events": paramsSchema("tasks.events"),
  "tasks.artifact": paramsSchema("tasks.artifact"),
  "tasks.diff": paramsSchema("tasks.diff"),
  "tasks.changes": paramsSchema("tasks.changes"),
  "tasks.combine": paramsSchema("tasks.combine"),
  "tasks.verification": paramsSchema("tasks.verification"),
  "tasks.evidence": paramsSchema("tasks.evidence"),
  "tasks.journal": paramsSchema("tasks.journal"),
  "tasks.create": paramsSchema("tasks.create"),
  "tasks.start": paramsSchema("tasks.start"),
  "tasks.resume": paramsSchema("tasks.resume"),
  "tasks.steer": paramsSchema("tasks.steer"),
  "tasks.cancel": paramsSchema("tasks.cancel"),
  "tasks.export": paramsSchema("tasks.export"),
  "tasks.gitHandoff": paramsSchema("tasks.gitHandoff"),
  "models.list": paramsSchema("models.list"),
  "skills.list": paramsSchema("skills.list"),
  "folders.list": paramsSchema("folders.list"),
  "folders.create": paramsSchema("folders.create"),
  "folders.update": paramsSchema("folders.update"),
  "folders.reorder": paramsSchema("folders.reorder"),
  "folders.delete": paramsSchema("folders.delete"),
  "folders.assign_session": paramsSchema("folders.assign_session"),
  "chatUiMold.get": paramsSchema("chatUiMold.get"),
  "chatUiMold.update": paramsSchema("chatUiMold.update"),
  "chatUiMold.undo": paramsSchema("chatUiMold.undo"),
  "chatUiMold.reset": paramsSchema("chatUiMold.reset"),
} satisfies ParamsByMethod;

export const ResultSchema = {
  "workbench.describe": DescribeResultSchema,
  "tasks.list": z.array(TaskSchema).max(10_000),
  "tasks.inspect": InspectResultSchema,
  "tasks.events": z.array(ActivityEventSchema).max(10_000),
  "tasks.artifact": ArtifactDataSchema,
  "tasks.diff": DiffResultSchema,
  "tasks.changes": ChangesResultSchema,
  "tasks.combine": TaskSchema,
  "tasks.verification": ReviewVerificationViewSchema,
  "tasks.evidence": EvidenceResultSchema,
  "tasks.journal": JournalResultSchema,
  "tasks.create": TaskSchema,
  "tasks.start": TaskSchema,
  "tasks.resume": TaskSchema,
  "tasks.steer": z.null(),
  "tasks.cancel": z.null(),
  "tasks.export": PatchExportSchema,
  "tasks.gitHandoff": GitHandoffResultSchema,
  "models.list": SelectableModelsSchema,
  "skills.list": z.array(SkillViewSchema).max(10_000),
  "folders.list": z.array(SessionFolderSchema).max(10_000),
  "folders.create": SessionFolderSchema,
  "folders.update": SessionFolderSchema,
  "folders.reorder": z.array(SessionFolderSchema).max(10_000),
  "folders.delete": z.object({ deleted: z.literal(true) }).strict(),
  "folders.assign_session": TaskSchema,
  "chatUiMold.get": ChatUiMoldRecordSchema,
  "chatUiMold.update": ChatUiMoldRecordSchema,
  "chatUiMold.undo": ChatUiMoldRecordSchema,
  "chatUiMold.reset": ChatUiMoldRecordSchema,
} satisfies Record<BridgeMethod, z.ZodTypeAny>;

export type ParsedParams<M extends BridgeMethod> = z.infer<
  (typeof ParamsSchema)[M]
>;
export type ParsedResult<M extends BridgeMethod> = z.infer<
  (typeof ResultSchema)[M]
>;
