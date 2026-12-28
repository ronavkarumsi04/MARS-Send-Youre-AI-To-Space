// Keep help independent of providers, stores and command runtimes.
export const DOCTOR_USAGE = [
  "Usage: mars doctor [--team-state DIR] [--agent-server URL] [--agent-server-key-env NAME]",
  "                   [--agent-server-root DIR] [--agent-server-allow-insecure-http]",
  "                   [--vllm URL] [--vllm-allow-remote] [--vllm-api-key-env NAME]",
  "Print initialization and integration diagnostics as JSON. Configured endpoints may be probed; no model request is made.",
].join("\n");

export const SMOKE_USAGE = [
  "Usage: mars smoke",
  "Initialize the execution runtime and print the probe result as JSON without running a task.",
].join("\n");

export const MODELS_USAGE = [
  "Usage: mars models [--trust-project] <command> [options]",
  "  list [--free] [--available]       List matching models as JSON.",
  "  providers                         Show configured providers and availability.",
  "  add-provider --id ID --base-url URL [--kind openai-compatible|anthropic] [--api-key-env NAME] [--force]",
  "  add --provider ID --model ID [--id ID] [--tools] [--vision] [--context N] [--free] [--force]",
  "  discover PROVIDER_ID [--save]     Query a provider and optionally save new models.",
  "  test MODEL_ID [--prompt TEXT]     Send one model request.",
  "  Project configuration is ignored unless --trust-project is set (or MARS_TRUST_PROJECT_CONFIG=1).",
].join("\n");

export const COMMANDS_USAGE = [
  "Usage: mars commands [--source DIR] list",
  '       mars commands [--source DIR] expand "/name arguments..."',
  "Slash commands are Markdown files in .mars/commands/*.md or .claude/commands/*.md (Claude Code format: optional frontmatter with description and argument-hint; $ARGUMENTS and $1..$9 placeholders).",
  "expand prints the prompt the workbench would send for that request; nothing is executed and no model is called.",
].join("\n");

export const PARALLEL_USAGE = [
  'Usage: mars parallel --task "request" --model ID --model ID [--source DIR] [--jobs N] --approve-read [--approve-write]',
  "Run 2–8 free, tool-capable models against the same committed HEAD. Repeat an ID for multiple attempts.",
  "Approvals apply to all candidates. No command execution, verification or merge. Ctrl-C cancels the batch.",
  "Prints unverified answers and diffs as JSON. --jobs defaults to 2 (1–4).",
].join("\n");

export const SESSION_USAGE = [
  "Usage: mars session [task] [--connection FILE] [--project ID] [--source DIR] [--theme mars-dark|mars-light] [--fixture demo|large [--journal available|unavailable]]",
  "Read-only terminal client for a running `mars serve` workbench: transcript, status line, /tasks, /resume (view only), /export, /graph, /proposals, /model, /context.",
  "It sends only read methods; start, steer, cancel and approvals are not in this client yet. --fixture runs over built-in fixture data (fixture evidence, no workbench).",
].join("\n");

export const RENDER_USAGE =
  "Usage: mars render [file] [--connectors id1,id2] [--address a@b.com]... [--follow-up N] [--json] [--width N] [--color]\nReads MARS Output Format text from FILE or stdin and prints it for a terminal. Nothing is executed: follow-ups, app triggers and review links are listed as proposals. --follow-up N prints only the hidden prompt of follow-up N.";

export const VAULT_USAGE = [
  "Usage: mars vault <export|import|status> --vault DIR [--state PRIVATE_DIR] [--source DIR] [--owner ID] [--project ID] [--workspace ID] [--graph ARTIFACT.json]... [--actor ID] [--allow-remove] [--strict] [--json]",
  "  export  mirror curated memory, skills and optional knowledge-graph artifacts into an Obsidian-compatible vault",
  "  import  turn vault edits into pending proposals (never writes to the memory or skill stores)",
  "  status  compare the vault manifest with the current store revisions",
  "  Defaults match mars serve: --owner local, --project project-<sha256(source)>, --state ~/.mars/workbench/<project>.",
].join("\n");

export const MEMORY_USAGE = [
  "Usage: mars memory proposals <list|accept|reject|revert> [PROPOSAL_ID] [--state PRIVATE_DIR] [--source DIR] [--owner ID] [--project ID] [--workspace ID] [--actor ID] [--json]",
  "  list    [--status pending|accepted|rejected|reverted] [--task TASK_ID]  show proposals and the current memory revision",
  "  accept  PROPOSAL_ID                                apply a pending proposal through the memory writer",
  "  reject  PROPOSAL_ID --reason TEXT                  close a pending proposal without writing memory",
  "  revert  PROPOSAL_ID --expected-revision N [--reason TEXT]  restore what an accepted proposal changed; fails if memory moved past N or a touched entry changed since",
  "  Decisions are recorded with --actor (default: the --owner). Defaults match mars serve: --owner local, --project project-<sha256(source)>, --state ~/.mars/workbench/<project>.",
].join("\n");

export const MCP_USAGE = [
  "Usage: mars mcp <list|review|reapprove|approve|revoke|test> [options]",
  "  All commands accept --state-dir DIR, --owner ID and --project ID.",
  "  Review options: --cwd DIR, --env-allow NAME (repeatable), --entrypoint FILE, --dependency-manifest FILE, --credential-header NAME, --credential-prefix TEXT.",
  "  mars mcp reapprove <server-id>   Restore an existing local server; guides you through its files.",
  "  For local review: --arg-kind <text|data|file|folder:path> for each --arg; optional --command-root <folder> and --pin-cwd.",
  "  mars mcp list [--state-dir <dir>] [--owner <id>] [--project <id>] [--json]",
  "  mars mcp review <server-id> (--command <cmd> --allow-stdio-probe [--arg <arg>]... | --url <url>) [--permission <cap>:<res>]... [--credential <ref>@<origin>]... [--json]",
  "  mars mcp approve <review-id> [--ttl-ms <ms>] [--approved-by <name>] [--json]",
  "  mars mcp revoke <grant-id> [--approved-by <name>] [--json]",
  "  mars mcp test <server-id> [--tool <name>] [--input <json>] [--permission <cap>:<res>]... [--credential-ref <ref>] [--target-origin <origin>] [--json]",
  "  Explicit review permissions replace the defaults; for HTTP tools, include --permission network.connect:<origin>.",
  "  If using a credential with explicit permissions, include --permission credential.use:<ref>.",
].join("\n");

export const SKILL_COMMANDS: Record<string, number> = {
  list: 0,
  show: 1,
  versions: 1,
  "restore-version": 2,
  pin: 1,
  unpin: 1,
  archive: 1,
  restore: 1,
  proposals: 0,
  gate: 1,
  gates: 1,
  trials: 1,
  report: 0,
  accept: 1,
  reject: 1,
  undo: 1,
  curate: 0,
};

export const SKILLS_USAGE = [
  "Usage: mars skills <command> [ARGS] [--state PRIVATE_DIR] [--source DIR] [--project ID] [--actor ID] [--json]",
  "  list [--all]                          live store skills, repository skills with lock provenance, and the store revision",
  "  show NAME                             one skill with its content",
  "  versions NAME                         saved versions of a skill",
  "  restore-version NAME VERSION_ID       bring back a saved version (the current one is versioned first)",
  "  pin NAME | unpin NAME                 exempt a skill from curation, or stop exempting it",
  "  archive NAME | restore NAME           archive a skill (nothing is deleted) or bring it back",
  "  proposals [--status pending|accepted|rejected]  proposals from background review",
  "  gate PROPOSAL_ID --trials FILE --evidence ID[,ID...]  run the held-out A/B gate on a JSON trials file and save the verdict",
  "  gates PROPOSAL_ID                     saved gate verdicts and overrides for a proposal",
  "  trials NAME --trials FILE [--scope KEY]  save held-out pairs for any skill",
  "  report [NAME] [--scope KEY] [--json]   verified solve-rate and cost evidence",
  "  accept PROPOSAL_ID [--without-gate --reason TEXT]  apply a pending proposal; one that creates or updates a skill needs a passing gate verdict (or --without-gate with a reason, which is recorded); fails if a skill it targets changed since it was made (proposals saved before per-skill checks: if any skill changed)",
  "  reject PROPOSAL_ID --reason TEXT      close a pending proposal without writing skills",
  "  undo REVIEW_ID                        undo every skill change one background review made; fails if a touched skill changed since",
  "  curate                                mark idle skills stale (14 days) and archive them (30 days); pinned skills are exempt",
  "  Changes are recorded with --actor (default: local). Defaults match mars serve: --project project-<sha256(source)>, --state ~/.mars/workbench/<project>.",
].join("\n");

export const TEAM_USAGE = [
  "Usage: mars team serve --state DIR [--port 7332] [--team ID] (--dev-users a,b,c | --auth-provider token|github|none) [--members a,b,c] [--auth-secret-env VAR] [--auth-issuer ISS] [--auth-audience AUD] [--github-api-url URL] [--github-allowed-ids 101,102] [--repo ID=DIR]... [--remote-repo ID=URL]... [--remote-auth-host HOST] [--repo-access ID=user,user]... [--agent-model ID] [--enable] [--quiet]",
  "       mars team enable|disable --state DIR",
  "       mars team stats --state DIR",
  "       mars team export --state DIR --out FILE [--force]",
  "       mars team import --state DIR --in FILE",
  "       mars team revoke --state DIR --user ID [--repo ID] [--team ID]",
  "       mars team readmit --state DIR --user ID [--team ID]",
  "       mars team grant --state DIR --user ID --repo ID [--team ID]",
  "       mars team rotate-tokens --state DIR",
  "  serve        open the store (pending migrations run first), register local/remote repos, start @MARS worker when --agent-model is set, listen on loopback, write <state>/team-connection.json (0600, no token)",
  "  enable/disable  flip the server-side team.enabled kill switch (default off; disable never deletes data, open streams are closed)",
  "  stats        print the redacted counters (team.metrics) and the flag state",
  "  export/import  JSON snapshot of every durable row (no tokens); import refuses a non-empty store",
  "  revoke       remove a user's repo access (--repo) or their team membership and dev token (no --repo)",
  "  rotate-tokens  replace every dev token; clients must re-import the new file",
  "  Auth providers: token (HS256 verified bearer tokens via MARS_TEAM_AUTH_SECRET), github (GitHub OAuth/PAT via /user), dev (--dev-users offline fallback), or none.",
].join("\n");

export const EVOLUTION_USAGE = [
  "Usage: mars evolution <command> --state DIR [options]",
  "  demo                                  offline FAKE end-to-end run (no model requests)",
  "  live-smoke [--run ID] [--model ID] [--image REF] [--scope KEY] [--generations N] [--children N] live OpenRouter :free proposer + Docker (--network=none) build + held-out gate",
  "  status|lineage|metrics|verify --run ID",
  "  champion|history --scope KEY",
  "  rollback --scope KEY --to SEQ --expect-version N",
].join("\n");

export const DATASETS_USAGE = [
  "Usage: mars datasets build --id DATASET_ID --out DIR [--held-out FILE ...] [--validation-fraction F] [--seed S] [--state PRIVATE_DIR] [--source DIR] [--project ID] [--owner ID] [--json]",
  "  Builds an SFT dataset from tasks whose newest host verdict passed on the exact exported patch.",
  "  --held-out FILE   tasks never trained on: a gate trials file, an optimization holdout record",
  "                    ({final_holdout}), or {source?, task_ids, requests?}; repeatable",
  "  Writes DIR/train.jsonl, DIR/validation.jsonl and DIR/manifest.json; an existing non-empty --out is refused and nothing partial is left.",
  "  Defaults match mars serve: --project project-<sha256(source)>, --state ~/.mars/workbench/<project>, --owner local.",
].join("\n");

export const SPECIALISTS_EVAL_USAGE = [
  "Usage: mars specialists evaluate --specialist ID@REVISION --held-out FILE",
  "         --model-key-env NAME --serving URL",
  "         --registry DIR --trust FILE --signing-key-id ID --vllm-profile FILE --expectations FILE --project ID",
  "         [--owner ID] [--max-tokens N] [--max-duration-ms N] [--prompt-optimized FILE]",
  "  Trust secrets are UTF-8. Temperature is zero; the matched job seed is forwarded to serving (best effort).",
  "  Self-hosted cost is zero; without --prompt-optimized both baseline prompts are identical.",
  "  Runs the candidate adapter against base on a held-out split (mars.held-out-split/v1)",
  "  under matched budget and seed, then records the verdict with the registry.",
  "  Refuses without a model key in NAME or reachable serving at URL.",
].join("\n");

export const LEARNING_BENCH_USAGE = [
  "Usage: mars bench learning --offline --out DIR [--seed TEXT] [--repo CHECKOUT] [--suite FILE]",
  "       mars bench learning --live --out DIR --repo CHECKOUT --suite FILE --plan FILE (--training-lineage FILE | --vendor-provenance FILE) [--resume]",
  "       mars bench learning --print-suite-pin --repo CHECKOUT --suite FILE",
].join("\n");

export const MARS_BENCH_TASKS_USAGE = [
  "Usage: mars bench tasks <list|add|match|dedup|validate> --store FILE [options]",
  "  list      [--split development|validation|final] [--status pending|approved|archived] [--language LANG] [--framework NAME]",
  "  add       --task FILE [--approve] [--approved-by ACTOR]",
  "  match     --skill SKILL.md [--skill-name NAME] [--evidence ID,ID] [--split validation|final] [--min-tasks N] [--max-tasks N]",
  "  dedup     [--threshold F]",
  "  validate  verify cross-split isolation and print repository digest",
].join("\n");

export const MARS_BENCH_USAGE = [
  "Usage: mars bench mars-bench --offline --out DIR [--experiments A,B,C,D,E,F,G,H,I] [--seed TEXT] [--repeats N] [--store FILE] [--split validation|final]",
  "  Run controlled OVAL subsystem ablation experiments (A-I) across multiple repositories with matched models, budgets, CIs, and contamination guards.",
].join("\n");

export const BENCH_USAGE = [
  "Usage: mars bench edit-formats (--offline [--profile small-model|oracle|patch-fluent|patch-hostile] | --live --model ID --max-usd N)",
  "         --out DIR [--arms mars:hashline,mars:replace,mars:apply_patch,omp-stock] [--repeats 3] [--suite DIR] [--repository NAME]",
  "         [--max-tokens N] [--max-tokens-per-task 1000000] [--max-usd-per-task N] [--max-duration-ms-per-task 300000]",
  "         [--training-lineage FILE]... [--signing-key-env NAME --signing-key-id ID] [--seed-salt TEXT]",
  "  Runs every task of the held-out edit suite in each MARS edit-format arm and in stock Oh My Pi (omp-stock)",
  "  with the same model, seed and per-task budget, then writes report.json (sha256, HMAC with a signing key),",
  "  report.md, trials.jsonl and raw transcripts under --out.",
  "  --offline uses deterministic scripted models (zero real model calls). --live calls the configured model",
  "  (~/.mars/models.json or $MARS_HOME/models.json: Ollama, OpenRouter, any OpenAI-compatible endpoint) and is",
  "  refused without --max-usd; the run is refused up front unless trials x per-task USD fits under it.",
  "",
  LEARNING_BENCH_USAGE,
  "",
  MARS_BENCH_TASKS_USAGE,
  "",
  MARS_BENCH_USAGE,
].join("\n");

export const VLLM_SERVE_USAGE = [
  "                  [--vllm http://127.0.0.1:8000] [--vllm-profile PROFILE.json] [--vllm-allow-remote] [--vllm-api-key-env NAME] [--vllm-dev-runtime-lora]",
];
export const VLLM_SERVE_HELP =
  "--vllm attaches to an operator-started vLLM v0.32.0 (MARS never starts it) as the `vllm` provider target. Loopback by default; a remote URL needs --vllm-allow-remote and https. Startup fails closed unless GET /version is the pinned release and GET /v1/models lists the base. --vllm-profile pins base, tokenizer and chat template so sha256-named LoRA adapters attest; without it only the base is registered. Adapters are static --lora-modules by default; --vllm-dev-runtime-lora is a development-only opt-in and MARS never sets VLLM_ALLOW_RUNTIME_LORA_UPDATING. The server's --api-key is read from MARS_VLLM_API_KEY (or --vllm-api-key-env) by name. Live vLLM use is unverified.";

export const SERVE_USAGE = [
  "Usage: mars serve [--source DIR] [--state PRIVATE_DIR] [--port 7331] [--owner ID] [--project ID] [--image REPO@sha256:DIGEST] [--checks HOST_CHECKS.json] [--trust-project] [--no-conventions]",
  "                  [--mcp-state-dir PRIVATE_DIR]",
  "                  [--research-search brave|searxng|tavily] [--research-api-key-env NAME] [--research-searxng-url URL] [--research-model ID] [--research-deny-host PATTERN]... [--browser-chromium PATH] [--browser-deny-host PATTERN]... [--browser-allow-input] [--graphify ARG]... [--graphify-os-wrapper]",
  "                  [--omniroute] [--omniroute-url http://localhost:20128] [--omniroute-start] [--omniroute-allow web-session|browser-session|caution|ambiguous|unknown]...",
  ...VLLM_SERVE_USAGE,
  "                  [--specialists-registry DIR --specialists-trust FILE --specialists-domain AREA/KIND] [--specialists-complexity light|medium|heavy]",
  "                  [--edit-format-evidence DIR [--edit-format-repository NAME] [--edit-format-key-env NAME --edit-format-key-id ID]]",
  "--edit-format-evidence loads `mars bench edit-formats` reports (report.json files; digest re-derived, HMAC checked when a key is given); each launch uses the best verified edit format for its model on this repository (default: the --source directory name), else the static default, and records the decision as task evidence. Simulated reports never decide.",
  "Specialists route per step with paid consent disabled. Trust secrets are UTF-8 environment values. Adapters fail closed to baseline unless --vllm and --vllm-profile attest the loaded adapter.",
  "                  [--workspace-provider local|remote] [--agent-server URL] [--agent-server-key-env MARS_AGENT_SERVER_API_KEY] [--agent-server-root /workspace/mars] [--agent-server-allow-insecure-http]",
  "--workspace-provider remote runs workspace shell/files/artifacts on a pinned OpenHands Agent Server (1.59.0) at --agent-server; planning and model calls stay in MARS. The session key is read from the named environment variable and never printed. A remote server interface is not an OS isolation guarantee: commands run with the Agent Server process's privileges on its host. Live remote acceptance is unverified.",
  "Without a pre-pulled digest-pinned image, command execution is disabled. No model request is made at startup. Connection credentials are written only to the private connection file.",
  "Code knowledge graph tools (mars_graph_build, mars_graph_query) are offered only with --graphify ARG (repeatable; the argv prefix of the pinned graphify 0.9.101 executable from a uv/venv install, optionally behind an OS sandbox such as bwrap, then pass --graphify-os-wrapper). Confinement without a wrapper is process-level only (argv, env allowlist, offline flags); the graph is a derived, rebuildable artifact.",
  "Repository conventions are read once from --source at startup: skill folders (skills/, .claude/skills, .codex/skills, .agents/skills) and slash commands (.mars/commands, .claude/commands) always; AGENTS.md/AGENTS.override.md/CLAUDE.md instruction files and .mars/hooks.json only with --trust-project. Hook commands run only through the sandboxed execute path with execute approval. --no-conventions disables all of it, including mars_apply_patch.",
  "Background research runs only with --research-search. The search credential is read from BRAVE_SEARCH_API_KEY / TAVILY_API_KEY (or --research-api-key-env NAME) at startup and never stored; the worker uses the free default model unless --research-model names another free model. Live research is unverified.",
  "Background browser tasks (mars_browse, mars_browse_result) run only with --browser-chromium PATH (a local Chromium/Chrome executable driven through playwright-core). Browsing is read-only unless --browser-allow-input grants typing and key presses, every request passes the MARS egress guard (no private addresses, no credentials in URLs), and the planner is the free default model. Live browsing is unverified.",
  "--omniroute adds a self-hosted OmniRoute gateway as the `omniroute` provider target (attach to a running instance; --omniroute-start spawns the pinned omniroute CLI on 127.0.0.1). Only free, non-excluded catalog models route; MARS keeps policy and sends its paid-consent state. OMNIROUTE_API_KEY (OmniRoute's own key) is read by name; upstream credentials stay in OmniRoute. Live OmniRoute use is unverified.",
  VLLM_SERVE_HELP,
].join("\n");
