// src/index.ts
import { Connector } from "@gety-ai/connector-sdk";

// src/config.ts
var DEFAULT_RESCAN_INTERVAL_POLLS = 24;
var DEFAULT_ATTACHMENT_CAP = 100;
var DEFAULT_ATTACHMENT_CONCURRENCY = 12;
var MAX_ATTACHMENT_CONCURRENCY = 32;
function syncInputs(config) {
  return {
    namespace: trimmed(config.namespace),
    page_mode: config.page_mode === "new_pages" ? "new_pages" : "full",
    include_daily_notes: config.include_daily_notes !== false,
    enable_deletes: config.enable_deletes !== false,
    rescan_interval_polls: resolveRescanInterval(config.rescan_interval_polls),
    extract_attachments: config.extract_attachments === true,
    ocr_mode: normalizeOcrMode(config.ocr_mode),
    staging_path: trimmed(config.staging_path) || DEFAULT_STAGING_PATH,
    max_staging_files: resolveMaxStagingFiles(config.max_staging_files),
    max_file_size_mb: resolveMaxFileSizeMb(config.max_file_size_mb),
    native_wait_seconds: resolveNativeWait(config.native_wait_seconds),
    attachment_poll_cap: resolveAttachmentCap(config.attachment_poll_cap),
    attachment_concurrency: resolveAttachmentConcurrency(
      config.attachment_concurrency
    ),
    open_target: normalizeOpenTarget(config.open_target)
  };
}
function normalizeOcrMode(value) {
  return value === "images" || value === "pdf" ? value : "off";
}
var DEFAULT_STAGING_PATH = "~/.gety-roam-staging";
var DEFAULT_NATIVE_WAIT_SECONDS = 10;
var MAX_NATIVE_WAIT_SECONDS = 28;
var DEFAULT_MAX_STAGING_FILES = 10;
var MAX_MAX_STAGING_FILES = 100;
function resolveMaxStagingFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_STAGING_FILES;
  return Math.min(Math.round(parsed), MAX_MAX_STAGING_FILES);
}
var DEFAULT_MAX_FILE_SIZE_MB = 50;
var MAX_MAX_FILE_SIZE_MB = 500;
function resolveMaxFileSizeMb(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_FILE_SIZE_MB;
  return Math.min(Math.round(parsed), MAX_MAX_FILE_SIZE_MB);
}
function resolveNativeWait(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_NATIVE_WAIT_SECONDS;
  }
  return Math.min(Math.round(parsed), MAX_NATIVE_WAIT_SECONDS);
}
function normalizeOpenTarget(value) {
  return value === "web" ? "web" : "desktop";
}
function resolveRescanInterval(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RESCAN_INTERVAL_POLLS;
  }
  return Math.max(1, Math.floor(parsed));
}
function resolveAttachmentCap(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_ATTACHMENT_CAP;
  }
  return Math.max(1, Math.floor(parsed));
}
function resolveAttachmentConcurrency(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_ATTACHMENT_CONCURRENCY;
  }
  return Math.min(MAX_ATTACHMENT_CONCURRENCY, Math.max(1, Math.floor(parsed)));
}
function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// src/roam/http.ts
var REQUEST_TIMEOUT_MS = 25e3;
var MAX_ATTEMPTS = 4;
var MAX_BACKOFF_MS = 1e4;
var MAX_RETRY_AFTER_MS = 3e4;
function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}
function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function abortReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  if (typeof DOMException !== "undefined" && reason instanceof DOMException) {
    return reason;
  }
  return new DOMException("Aborted", "AbortError");
}
function retryDelayMs(response, attempt) {
  const header = Number(response.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) {
    return Math.min(header * 1e3, MAX_RETRY_AFTER_MS);
  }
  return Math.min(1e3 * 2 ** attempt, MAX_BACKOFF_MS);
}
var ApiError = class extends Error {
};
async function readJson(route, response) {
  const text = await response.text();
  if (text.trim() === "") {
    throw new ApiError(`Roam ${route} returned an empty response.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(
      `Roam ${route} returned a non-JSON response: ${text.slice(0, 200)}`
    );
  }
}
async function fetchJsonWithRetry(url, init, fetcher, route, callerSignal) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (callerSignal?.aborted) throw abortReason(callerSignal);
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    try {
      const response = await fetcher(url, { ...init, signal });
      if (callerSignal?.aborted) {
        await response.body?.cancel().catch(() => {
        });
        throw abortReason(callerSignal);
      }
      if (!response.ok) {
        if (isRetryableStatus(response.status) && attempt < MAX_ATTEMPTS) {
          await response.body?.cancel().catch(() => {
          });
          await sleep(retryDelayMs(response, attempt), callerSignal);
          if (callerSignal?.aborted) throw abortReason(callerSignal);
          continue;
        }
        throw await describeHttpError(route, response);
      }
      return await readJson(route, response);
    } catch (error) {
      if (callerSignal?.aborted) throw abortReason(callerSignal);
      if (error instanceof ApiError) {
        throw error;
      }
      lastError = error;
      if (attempt === MAX_ATTEMPTS) {
        break;
      }
      await sleep(Math.min(1e3 * 2 ** attempt, MAX_BACKOFF_MS), callerSignal);
    }
  }
  if (callerSignal?.aborted) throw abortReason(callerSignal);
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `Roam Backend API ${route} is unreachable after ${MAX_ATTEMPTS} attempts: ${message}`
  );
}
async function describeHttpError(route, response) {
  const detail = extractErrorMessage(await response.text());
  const suffix = detail === "" ? "" : `: ${detail}`;
  if (response.status === 401 || response.status === 403) {
    return new ApiError(
      `Roam rejected the API token on ${route} (HTTP ${response.status}${suffix}). Create a read-only token under Roam Settings -> Graph -> API tokens.`
    );
  }
  return new ApiError(
    `Roam ${route} failed with HTTP ${response.status}${suffix}`
  );
}
function extractErrorMessage(text) {
  if (text.trim() === "") {
    return "";
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.slice(0, 300).trim();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return text.slice(0, 300).trim();
  }
  const body = parsed;
  for (const key of ["message", "error", "detail"]) {
    const value = body[key];
    if (typeof value === "string") {
      return value.slice(0, 300);
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const nested = value.message;
      if (typeof nested === "string") {
        return nested.slice(0, 300);
      }
    }
  }
  return text.slice(0, 300).trim();
}

// src/roam/values.ts
var MIN_PLAUSIBLE_MS = 9783072e5;
var MAX_PLAUSIBLE_MS = 41024448e5;
var ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
function asString(value) {
  return typeof value === "string" ? value : null;
}
function asMs(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function asObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value;
}
function toRfc3339(value) {
  if (typeof value === "string" && ISO_WITH_ZONE.test(value)) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  const ms = asMs(value);
  if (ms == null || ms < MIN_PLAUSIBLE_MS || ms > MAX_PLAUSIBLE_MS) {
    return null;
  }
  return new Date(ms).toISOString();
}

// src/roam/parse.ts
function pullFromRow(row) {
  if (!Array.isArray(row)) {
    return row;
  }
  return row.find((cell) => asObject(cell) != null) ?? null;
}
function parsePageRow(row) {
  const page = asObject(row);
  if (page == null) {
    return null;
  }
  const uid = asString(page[":block/uid"]);
  const title = asString(page[":node/title"]);
  if (uid == null || title == null) {
    return null;
  }
  const { blocks, refTitles, refTexts } = parseBlocks(page);
  return {
    uid,
    title,
    createdAtMs: asMs(page[":create/time"]),
    editedAtMs: asMs(page[":edit/time"]),
    blocks,
    refTitles,
    ...Object.keys(refTexts).length === 0 ? {} : { refTexts }
  };
}
function parseBlocks(page) {
  const blocks = /* @__PURE__ */ new Map();
  const refTitles = {};
  const refTexts = {};
  collectBlocks(page[":block/children"], null, blocks, refTitles, refTexts);
  return { blocks: [...blocks.values()], refTitles, refTexts };
}
function collectBlocks(value, parentUid, blocks, refTitles, refTexts) {
  if (!Array.isArray(value)) {
    return;
  }
  for (const entry of value) {
    const node = asObject(entry);
    if (node == null) {
      continue;
    }
    const uid = asString(node[":block/uid"]);
    if (uid == null) {
      continue;
    }
    let block = blocks.get(uid);
    if (block == null) {
      block = {
        uid,
        parent: parentUid,
        string: "",
        order: 0,
        createdAtMs: null,
        editedAtMs: null,
        refs: [],
        heading: null
      };
      blocks.set(uid, block);
    } else if (parentUid != null && block.parent == null) {
      block.parent = parentUid;
    }
    const text = asString(node[":block/string"]);
    if (text != null) {
      block.string = text;
    }
    const order = asMs(node[":block/order"]);
    if (order != null) {
      block.order = order;
    }
    const createdAtMs = asMs(node[":create/time"]);
    if (createdAtMs != null) {
      block.createdAtMs = createdAtMs;
    }
    const editedAtMs = asMs(node[":edit/time"]);
    if (editedAtMs != null) {
      block.editedAtMs = editedAtMs;
    }
    const heading = parseHeading(node[":block/heading"]);
    if (heading != null) {
      block.heading = heading;
    }
    for (const ref of parseRefs(node[":block/refs"])) {
      block.refs.push(ref.uid);
      if (ref.title != null && refTitles[ref.uid] === void 0) {
        refTitles[ref.uid] = ref.title;
      }
      if (ref.text != null && refTexts[ref.uid] === void 0) {
        refTexts[ref.uid] = ref.text;
      }
    }
    block.refs = [...new Set(block.refs)];
    collectBlocks(node[":block/children"], uid, blocks, refTitles, refTexts);
  }
}
function parseRefs(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const refs = [];
  for (const entry of value) {
    const node = asObject(entry);
    const uid = asString(node?.[":block/uid"]);
    if (uid == null) {
      continue;
    }
    const title = asString(node?.[":node/title"]);
    const text = asString(node?.[":block/string"]);
    const ref = { uid };
    if (title != null) ref.title = title;
    if (text != null) ref.text = text;
    refs.push(ref);
  }
  return refs;
}
function parseHeading(value) {
  const level = typeof value === "string" ? Number(value) : value;
  if (typeof level !== "number" || !Number.isFinite(level)) {
    return null;
  }
  const rounded = Math.floor(level);
  return rounded >= 1 && rounded <= 3 ? rounded : null;
}
function collectRefUids(page) {
  const refs = /* @__PURE__ */ new Set();
  for (const block of page.blocks) {
    for (const uid of block.refs) {
      refs.add(uid);
    }
  }
  return [...refs].sort();
}

// src/roam/query.ts
function pullSelector(options) {
  const parts = [":block/uid", ":block/string"];
  if (options.heading) {
    parts.push(":block/heading");
  }
  if (options.order) {
    parts.push(":block/order");
  }
  parts.push(
    "{:block/refs [:block/uid :node/title :block/string]}",
    "{:block/children ...}"
  );
  return `{:block/children [${parts.join(" ")}]}`;
}
function queryShapeCandidates(capabilities, kind = "pages") {
  const flags = (value) => value === false ? [false] : [true, false];
  const createdCandidates = flags(capabilities.created);
  const editedCandidates = kind === "pages" ? flags(capabilities.edited) : [false];
  const orderCandidates = kind === "pages" ? flags(capabilities.order) : [false];
  const headingCandidates = kind === "pages" ? flags(capabilities.heading) : [false];
  const shapes = [];
  for (const created of createdCandidates) {
    for (const edited of editedCandidates) {
      if (edited && !created) {
        continue;
      }
      for (const order of orderCandidates) {
        for (const heading of headingCandidates) {
          shapes.push({ created, edited, order, heading });
        }
      }
    }
  }
  return shapes.sort((a, b) => score(b) - score(a));
}
function score(shape) {
  return (shape.created ? 4 : 0) + (shape.edited ? 2 : 0) + (shape.order ? 1 : 0) + (shape.heading ? 1 : 0);
}
function buildPageQueryVariants(options, capabilities) {
  return queryShapeCandidates(capabilities, "pages").map(
    (shape) => buildPageQuery({ ...options, ...shape })
  );
}
function buildUidQueryVariants(options, capabilities) {
  return queryShapeCandidates(capabilities, "uids").map(
    (shape) => buildUidQuery({ ...options, created: shape.created })
  );
}
function buildPageQuery(options) {
  const where = ["[?p :node/title ?title]", "[?p :block/uid ?uid]"];
  const selector = [":block/uid", ":node/title"];
  const uses = {
    created: false,
    edited: false,
    order: false,
    heading: false
  };
  const parameters = [];
  const namespace = options.namespace ?? "";
  if (namespace !== "") {
    const name = `?namespace${parameters.length}`;
    where.push(`[(re-find (re-pattern ${name}) ?title)]`);
    parameters.push({
      name,
      // A plain string: `args` is JSON, not EDN. Quoting it here would send
      // the quote characters to `re-pattern`.
      value: namespaceRegexSource(namespace)
    });
  }
  if (options.created) {
    where.push("[?p :create/time ?created]");
    selector.push(":create/time");
    uses.created = true;
  }
  if (options.created && options.sinceCreatedMs != null) {
    const name = `?watermark${parameters.length}`;
    where.push(`[(> ?created ${name})]`);
    parameters.push({ name, value: options.sinceCreatedMs });
  }
  if (options.edited) {
    where.push("[?p :edit/time ?edited]");
    selector.push(":edit/time");
    uses.edited = true;
  }
  if (options.edited && options.sinceEditedMs != null) {
    const name = `?edited${parameters.length}`;
    where.push(`[(> ?edited ${name})]`);
    parameters.push({ name, value: options.sinceEditedMs });
  }
  if (options.uid != null) {
    const name = `?target${parameters.length}`;
    where.push(`[(= ?uid ${name})]`);
    parameters.push({ name, value: options.uid });
  }
  if (options.uids != null && options.uids.length > 0) {
    const start = parameters.length;
    const names = options.uids.map((_, index) => `?chunk${start + index}`);
    where.push(`[(or ${names.map((name) => `(= ?uid ${name})`).join(" ")})]`);
    options.uids.forEach((value, index) => {
      parameters.push({ name: names[index], value });
    });
  }
  if (options.order) {
    uses.order = true;
  }
  uses.heading = options.heading;
  selector.push(pullSelector(options));
  const input = parameters.length === 0 ? ":in $" : `:in $ ${parameters.map((parameter) => parameter.name).join(" ")}`;
  return {
    query: [
      `[:find (pull ?p [${selector.join(" ")}])`,
      ` ${input}`,
      ` :where ${where.join(" ")}`,
      ` :limit ${clampLimit(options.limit)}]`
    ].join("\n"),
    args: parameters.map((parameter) => parameter.value),
    uses
  };
}
function buildUidQuery(options) {
  const where = ["[?p :node/title ?title]", "[?p :block/uid ?uid]"];
  const parameters = [];
  const namespace = options.namespace ?? "";
  if (namespace !== "") {
    const name = `?namespace${parameters.length}`;
    where.push(`[(re-find (re-pattern ${name}) ?title)]`);
    parameters.push({
      name,
      // A plain string: `args` is JSON, not EDN. Quoting it here would send
      // the quote characters to `re-pattern`.
      value: namespaceRegexSource(namespace)
    });
  }
  if (options.created) {
    where.push("[?p :create/time ?created]");
  }
  const input = parameters.length === 0 ? ":in $" : `:in $ ${parameters.map((parameter) => parameter.name).join(" ")}`;
  const find = options.created ? "[:find ?uid ?created" : "[:find ?uid";
  return {
    query: [
      find,
      ` ${input}`,
      ` :where ${where.join(" ")}`,
      ` :limit ${clampLimit(options.limit)}]`
    ].join("\n"),
    args: parameters.map((parameter) => parameter.value),
    uses: {
      created: options.created,
      edited: false,
      order: false,
      heading: false
    }
  };
}
function clampLimit(limit) {
  if (!Number.isFinite(limit)) {
    return 1;
  }
  return Math.max(1, Math.floor(limit));
}
function namespaceRegexSource(namespace) {
  const escaped = namespace.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `^${escaped}(?:/|$)`;
}

// src/roam/client.ts
var BACKEND_BASE_URL = "https://api.roamresearch.com/api/graph";
var PAGE_READ_LIMIT = 1e5;
function isAttributeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /input error|does not conform to spec|invalid keyword|incorrect input|unknown attribute|unrecognized|invalid attribute|missing attribute|no such/i.test(message);
}
function createRoamClient(options) {
  const transport = options.transport ?? fetch;
  const base = `${BACKEND_BASE_URL}/${encodeURIComponent(options.graph)}`;
  const token = options.apiToken.trim();
  const headers = {
    "Accept": "application/json",
    "Content-Type": "application/json",
    "X-Authorization": `Bearer ${token}`,
    "Authorization": `Bearer ${token}`
  };
  const capabilities = options.capabilities ?? {};
  async function call(route, body) {
    const container = asObject(
      await fetchJsonWithRetry(
        `${base}/${route}`,
        { method: "POST", headers, body: JSON.stringify(body) },
        transport,
        route,
        options.signal
      )
    );
    if (container == null || !("result" in container)) {
      throw new Error(`Roam ${route} response did not contain a result.`);
    }
    const { result } = container;
    return Array.isArray(result) ? result : [result];
  }
  async function runVariants(variants, transform) {
    let lastError;
    const attempted = {
      created: false,
      edited: false,
      order: false,
      heading: false
    };
    for (const variant of variants) {
      attempted.created ||= variant.uses.created;
      attempted.edited ||= variant.uses.edited;
      attempted.order ||= variant.uses.order;
      attempted.heading ||= variant.uses.heading;
      let rows;
      try {
        rows = await call("q", {
          query: variant.query,
          args: variant.args
        });
      } catch (error) {
        if (!isAttributeError(error)) {
          throw error;
        }
        lastError = error;
        continue;
      }
      const learned = (used, tried, current) => used ? true : tried ? current === true : current;
      capabilities.created = learned(
        variant.uses.created,
        attempted.created,
        capabilities.created
      );
      capabilities.edited = learned(
        variant.uses.edited,
        attempted.edited,
        capabilities.edited
      );
      capabilities.order = learned(
        variant.uses.order,
        attempted.order,
        capabilities.order
      );
      capabilities.heading = learned(
        variant.uses.heading,
        attempted.heading,
        capabilities.heading
      );
      return transform(rows, variant);
    }
    throw lastError ?? new Error("Roam query failed.");
  }
  async function list(options2) {
    const variants = buildPageQueryVariants(options2, capabilities);
    return await runVariants(variants, (rows, variant) => rows.map((row) => parsePageRow(pullFromRow(row))).filter((page) => page != null).map(
      (page) => variant.uses.created ? page : { ...page, createdAtMs: null, editedAtMs: null }
    ));
  }
  return {
    capabilities,
    async probe() {
      if (capabilities.created !== void 0 && capabilities.edited !== void 0 && capabilities.order !== void 0) {
        return capabilities;
      }
      try {
        await list({ limit: 1 });
      } catch (error) {
        if (!isAttributeError(error)) {
          throw error;
        }
      }
      return capabilities;
    },
    listPages(options2) {
      return list(options2);
    },
    async findPage(uid) {
      const pages = await list({ limit: 1, uid });
      return pages[0] ?? null;
    },
    async listPageUids(options2) {
      const variants = buildUidQueryVariants(options2, capabilities);
      return await runVariants(variants, (rows) => {
        const uids = /* @__PURE__ */ new Set();
        for (const row of rows) {
          const cells = Array.isArray(row) ? row : [row];
          const uid = asString(cells[0]);
          if (uid != null) {
            uids.add(uid);
          }
        }
        return [...uids].sort();
      });
    }
  };
}

// src/state.ts
var DOC_TYPE = "roam:page";
var ATTACHMENT_DOC_TYPE = "roam:attachment";
function refreshAttachmentDocs(state) {
  state.attachment_docs = Object.values(state.attachments).filter((record) => record.emitted === true).map((record) => record.docId).sort();
}
function createInitialState() {
  return {
    phase: "pages",
    snapshot: {},
    known: [],
    attachments: {},
    attachment_docs: [],
    snapshot_authoritative: false,
    seen: [],
    created_watermark: null,
    edited_watermark: null,
    titles: {},
    polls: 0,
    last_full_scan_poll: 0,
    capabilities: {},
    namespace: "",
    page_mode: null,
    page_refs: {},
    backlinks: {},
    refresh_uids: []
  };
}
function resolveState(lastState, inputs) {
  const previous = asState(lastState);
  const invalidated = previous == null || (previous.page_mode ?? null) !== inputs.page_mode || (previous.namespace ?? "") !== inputs.namespace;
  const state = previous == null ? createInitialState() : invalidated ? {
    ...createInitialState(),
    // Kept across an invalidation: still true of the source.
    known: previous.known ?? [],
    attachments: previous.attachments ?? {},
    attachment_docs: previous.attachment_docs ?? [],
    titles: previous.titles ?? {},
    capabilities: previous.capabilities ?? {},
    // Page uids mean nothing under another namespace, so the edges go.
    page_refs: {},
    backlinks: {},
    refresh_uids: []
  } : {
    ...createInitialState(),
    ...previous,
    snapshot: previous.snapshot ?? {},
    known: previous.known ?? [],
    attachments: previous.attachments ?? {},
    attachment_docs: previous.attachment_docs ?? [],
    seen: previous.seen ?? [],
    titles: previous.titles ?? {},
    capabilities: previous.capabilities ?? {},
    ...backlinkState(previous),
    refresh_uids: previous.refresh_uids ?? []
  };
  state.namespace = inputs.namespace;
  state.page_mode = inputs.page_mode;
  state.polls = Math.max(1, Math.floor((previous?.polls ?? 0) + 1));
  const midCycle = state.phase !== "pages";
  const rescanInterval = Math.max(1, inputs.rescan_interval_polls);
  const dueForFullScan = invalidated || state.last_full_scan_poll === 0 || state.polls - state.last_full_scan_poll >= rescanInterval;
  return {
    state,
    probeNewPages: !midCycle && inputs.page_mode === "new_pages" && state.created_watermark != null && !dueForFullScan
  };
}
function backlinkState(previous) {
  return {
    page_refs: previous.page_refs ?? {},
    backlinks: previous.backlinks ?? {}
  };
}
function asState(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value;
}
function mergeUids(known, fresh) {
  const merged = new Set(known);
  for (const uid of fresh) {
    merged.add(uid);
  }
  return [...merged];
}
function pruneSnapshot(snapshot, seen) {
  const pruned = {};
  for (const uid of seen) {
    pruned[uid] = snapshot[uid] ?? "";
  }
  return pruned;
}
function mergeSnapshots(current, fresh) {
  return { ...current, ...fresh };
}
function maxNullable(candidate, current) {
  if (candidate == null) {
    return current;
  }
  if (current == null) {
    return candidate;
  }
  return Math.max(candidate, current);
}

// src/sync/pages.ts
import { del as del3, upsert as upsert2 } from "@gety-ai/connector-sdk";

// src/attachments/refs.ts
var IMAGE_PATTERN = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
var PDF_COMPONENT_PATTERN = /\{\{(?:\[\[pdf\]\]|pdf)\s*:\s*(https?:\/\/[^}\s]+)\}\}/gi;
var FILE_LINK_PATTERN = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/gi;
var MAX_ALIAS_CHARS = 120;
var MAX_ATTACHMENTS_PER_PAGE = 200;
var ROAM_HOST_SUFFIXES = [
  "firebasestorage.googleapis.com",
  "roam-research.firebaseapp.com"
];
var IMAGE_EXTENSIONS = /* @__PURE__ */ new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "tif",
  "tiff",
  "heic"
]);
var DOCUMENT_EXTENSIONS = /* @__PURE__ */ new Set([
  "doc",
  "docx",
  "dot",
  "rtf",
  "odt",
  "pages",
  "ppt",
  "pptx",
  "key"
]);
var SPREADSHEET_EXTENSIONS = /* @__PURE__ */ new Set([
  "xls",
  "xlsx",
  "xlsm",
  "csv",
  "ods",
  "numbers"
]);
function isRoamHosted(url) {
  let host;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return false;
  }
  return ROAM_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
}
function isPrivateAddress(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4 != null) {
    const [first, second] = [Number(ipv4[1]), Number(ipv4[2])];
    if (first === 0 || first === 10 || first === 127 || first === 169 || first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168) {
      return true;
    }
  }
  if (host.includes(":")) {
    const bare = host.replace(/^\[|\]$/g, "");
    if (bare === "::1" || bare === "::" || bare.startsWith("fe80:") || bare.startsWith("fc") || bare.startsWith("fd")) {
      return true;
    }
  }
  return false;
}
function attachmentName(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url;
  }
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
  }
  const segments = decoded.split("/").filter((segment) => segment !== "");
  return segments.length === 0 ? "attachment" : segments[segments.length - 1];
}
function extensionOf(name) {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) {
    return "";
  }
  return name.slice(index + 1).toLowerCase();
}
function extensionKind(extension) {
  const ext = extension.replace(/^\./, "").toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (DOCUMENT_EXTENSIONS.has(ext)) return "document";
  if (SPREADSHEET_EXTENSIONS.has(ext)) return "spreadsheet";
  return null;
}
function classifyAttachment(url, name) {
  const extension = extensionOf(name ?? attachmentName(url));
  if (IMAGE_EXTENSIONS.has(extension)) {
    return "image";
  }
  if (extension === "pdf") {
    return "pdf";
  }
  if (DOCUMENT_EXTENSIONS.has(extension)) {
    return "document";
  }
  if (SPREADSHEET_EXTENSIONS.has(extension)) {
    return "spreadsheet";
  }
  return "file";
}
function collectAttachments(page) {
  const found = /* @__PURE__ */ new Map();
  const add = (rawUrl, asImage, blockUid, rawAlias, forceKind) => {
    if (found.size >= MAX_ATTACHMENTS_PER_PAGE) {
      return;
    }
    const url = rawUrl.replace(/[),.;]+$/, "");
    if (found.has(url) || isPrivateAddress(url)) {
      return;
    }
    const name = attachmentName(url);
    const kind = forceKind ?? (asImage ? "image" : classifyAttachment(url, name));
    if (!isRoamHosted(url) && kind !== "image") {
      return;
    }
    const alias = cleanAlias(rawAlias, name);
    found.set(url, {
      pageUid: page.uid,
      blockUid,
      url,
      name,
      kind,
      ...alias === null ? {} : { alias }
    });
  };
  for (const block of page.blocks) {
    if (found.size >= MAX_ATTACHMENTS_PER_PAGE) {
      break;
    }
    const text = block.string;
    for (const match of text.matchAll(IMAGE_PATTERN)) {
      add(match[2], true, block.uid, match[1]);
    }
    for (const match of text.matchAll(PDF_COMPONENT_PATTERN)) {
      add(match[1], false, block.uid, void 0, "pdf");
    }
    for (const match of text.matchAll(FILE_LINK_PATTERN)) {
      add(match[2], false, block.uid, match[1]);
    }
  }
  return [...found.values()];
}
function cleanAlias(rawAlias, name) {
  if (rawAlias == null) {
    return null;
  }
  const alias = rawAlias.replace(/\s+/g, " ").trim();
  if (alias === "" || alias === name || alias.length > MAX_ALIAS_CHARS) {
    return null;
  }
  return alias;
}
function attachmentDocId(pageUid, url) {
  return `${pageUid}:${shortHash(url)}`;
}
function shortHash(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// src/roam/links.ts
var APP_URL_SCHEME = "roam://#/app";
var WEB_URL_SCHEME = "https://roamresearch.com/#/app";
function baseUrlFor(target) {
  return target === "web" ? WEB_URL_SCHEME : APP_URL_SCHEME;
}
function buildPageUrl(graph, uid, target = "desktop") {
  return `${baseUrlFor(target)}/${encodeURIComponent(graph)}/page/${encodeURIComponent(uid)}`;
}
function buildBlockUrl(graph, blockUid, target = "desktop") {
  return `${baseUrlFor(target)}/${encodeURIComponent(graph)}/page/${encodeURIComponent(blockUid)}`;
}
function isDailyNoteUid(uid) {
  return parseDailyNoteUid(uid) != null;
}
function parseDailyNoteUid(uid) {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(uid);
  if (match == null) {
    return null;
  }
  const first = Number(match[1]);
  const second = Number(match[2]);
  const year = Number(match[3]);
  if (year < 1970 || year > 2999) {
    return null;
  }
  let month = first;
  let day = second;
  if (first > 12 && second <= 12) {
    day = first;
    month = second;
  } else if (first > 12) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const iso = `${match[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = /* @__PURE__ */ new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.getUTCMonth() !== month - 1 ? null : iso;
}
function dailyNoteUid(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day}-${date.getFullYear()}`;
}
function hotDailyNoteUids(now) {
  const yesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    // Day 0 of next month is the last day of this one; the Date constructor
    // normalises `getDate() - 1` across months and DST for us.
    now.getDate() - 1
  );
  const uids = [dailyNoteUid(now), dailyNoteUid(yesterday)];
  return [...new Set(uids)];
}

// src/roam/titles.ts
function namespaceOf(title) {
  const segments = title.split("/").map((segment) => segment.trim()).filter((segment) => segment !== "");
  if (segments.length < 2) {
    return null;
  }
  return { name: segments[0], path: segments.join(" > ") };
}

// src/docs.ts
var MAX_PAGE_CONTENT_BYTES = 4 * 1024 * 1024;
var PAGE_DOC_VERSION = 5;
var MAX_BLOCK_UIDS_BYTES = 16 * 1024;
function pageHashInput(content) {
  return `v${PAGE_DOC_VERSION}:${content}`;
}
function truncateToBytes(text, maxBytes) {
  const limit = Math.max(0, Math.floor(maxBytes));
  const candidate = text.length > limit * 2 ? text.slice(0, limit * 2) : text;
  const bytes = new TextEncoder().encode(candidate);
  if (bytes.length <= limit && candidate.length === text.length) {
    return { text, truncated: false };
  }
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, limit)).replace(/\uFFFD+$/, "");
  return { text: head, truncated: true };
}
function buildPageDoc(options) {
  const { page, content, hash, graph, openTarget = "desktop" } = options;
  const createdAt = toRfc3339(page.createdAtMs);
  const updatedAt = toRfc3339(page.editedAtMs) ?? createdAt;
  const backlinks = inboundTitles(options.backlinkTitles ?? [], page.title);
  const linkedPages = linkedTitles(options.linkedPages ?? [], page.title);
  const namespace = namespaceOf(page.title);
  const dailyDate = parseDailyNoteUid(page.uid);
  const capped = truncateToBytes(
    dailyDate == null ? content : withDailyHeader(content, dailyDate),
    MAX_PAGE_CONTENT_BYTES
  );
  const body = capped.text;
  const title = dailyDate == null ? page.title : `${page.title} (${dailyDate} \u6BCF\u65E5\u7B14\u8BB0)`;
  const blockUids = buildBlockUidMap(
    options.lineUids ?? [],
    body,
    dailyDate == null ? 0 : 2
  );
  return {
    id: page.uid,
    title,
    content: body,
    content_format: "markdown",
    doc_type: DOC_TYPE,
    ...updatedAt == null ? {} : { doc_updated_at: updatedAt },
    original_file_size: content.length,
    metadata: {
      url: buildPageUrl(graph, page.uid, openTarget),
      web_url: buildPageUrl(graph, page.uid, "web"),
      app_url: buildPageUrl(graph, page.uid, "desktop"),
      graph,
      uid: page.uid,
      type: isDailyNoteUid(page.uid) ? "daily_note" : "page",
      block_count: page.blocks.length,
      content_hash: hash,
      ...createdAt == null ? {} : { created_at: createdAt },
      // ISO, so a daily note sorts and ranges with the rest of the corpus
      // instead of needing the localized title parsed back out.
      ...dailyDate == null ? {} : { daily_date: dailyDate },
      ...namespace == null ? {} : {
        namespace: namespace.name,
        namespace_path: namespace.path
      },
      ...linkedPages.length === 0 ? {} : {
        linked_pages: linkedPages.join(" ")
      },
      ...backlinks.length === 0 ? {} : { backlinks: backlinks.join(" ") },
      ...blockUids.map == null ? {} : { block_uids: blockUids.map },
      ...blockUids.truncated ? { block_uids_truncated: true } : {},
      ...capped.truncated ? { truncated: true } : {}
    }
  };
}
function buildBlockUidMap(lineUids, body, lineShift) {
  if (lineUids.length === 0) return { truncated: false };
  const bodyLines = body.split("\n").length;
  const encoder = new TextEncoder();
  const map = {};
  let bytes = 2;
  let truncated = false;
  for (const [rawLine, uid] of lineUids) {
    const line = rawLine + lineShift;
    if (line > bodyLines) continue;
    const key = String(line);
    const entryBytes = encoder.encode(
      `${JSON.stringify(key)}:${JSON.stringify(uid)}`
    ).length;
    const separator = Object.keys(map).length === 0 ? 0 : 1;
    if (bytes + separator + entryBytes > MAX_BLOCK_UIDS_BYTES) {
      truncated = true;
      break;
    }
    map[key] = uid;
    bytes += separator + entryBytes;
  }
  return { map, truncated };
}
function inboundTitles(titles, ownTitle) {
  const unique = /* @__PURE__ */ new Set();
  for (const title of titles) {
    const trimmed2 = title.trim();
    if (trimmed2 !== "" && trimmed2 !== ownTitle) unique.add(trimmed2);
  }
  return [...unique].sort();
}
function buildAttachmentDoc(options) {
  const { ref, text, method, pageTitle, graph, fileSize } = options;
  const openTarget = options.openTarget ?? "desktop";
  const label = ref.alias ?? ref.name;
  const title = pageTitle === "" ? label : `${label} \u2014 ${pageTitle}`;
  const lineage = pageTitle === "" ? {} : {
    // The attachment's own body has no idea which page it came from; the
    // header makes the chunk self-describing when it is retrieved alone.
    page_url: buildPageUrl(graph, ref.pageUid, openTarget),
    page_title: pageTitle
  };
  const updatedAt = toRfc3339(options.updatedAtMs ?? null);
  const header = attachmentHeader(pageTitle, ref.blockUid);
  return {
    id: attachmentDocId(ref.pageUid, ref.url),
    title,
    // The text alone does not say where it came from, and a chunk retrieved
    // on its own cannot be opened by the reader without that context.
    content: header === "" ? text : `${header}${text}`,
    content_format: header === "" ? "plaintext" : "markdown",
    doc_type: ATTACHMENT_DOC_TYPE,
    ...updatedAt == null ? {} : { doc_updated_at: updatedAt },
    parent_id: ref.pageUid,
    original_file_size: fileSize,
    metadata: {
      url: ref.blockUid == null ? buildPageUrl(graph, ref.pageUid, openTarget) : buildBlockUrl(graph, ref.blockUid, openTarget),
      web_url: buildPageUrl(graph, ref.pageUid, "web"),
      app_url: buildPageUrl(graph, ref.pageUid, "desktop"),
      file_url: ref.url,
      ...lineage,
      graph,
      page_uid: ref.pageUid,
      attachment_name: ref.name,
      attachment_kind: ref.kind,
      extraction: method
    }
  };
}
var WEEKDAYS = ["\u65E5", "\u4E00", "\u4E8C", "\u4E09", "\u56DB", "\u4E94", "\u516D"];
function withDailyHeader(content, isoDate) {
  const header = `> \u{1F4C5} **\u65E5\u671F**: ${isoDate} | **\u661F\u671F**: ${weekdayOf(isoDate)}`;
  if (!content.startsWith("# ")) {
    return `${header}

${content}`;
  }
  const end = content.indexOf("\n");
  return `${content.slice(0, end)}

${header}${content.slice(end)}`;
}
function weekdayOf(isoDate) {
  const date = /* @__PURE__ */ new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return "";
  return WEEKDAYS[date.getUTCDay()] ?? "";
}
function attachmentHeader(pageTitle, blockUid) {
  if (pageTitle === "" && blockUid == null) return "";
  const lines = [pageTitle === "" ? null : `> Roam page: [[${pageTitle}]]`].filter((line) => line != null);
  if (blockUid != null) lines.push(`> Block: ((${blockUid}))`);
  return `${lines.join("\n")}

`;
}
var STYLE_REF_PATTERN = /^(?:\.|r?c-|bc-|bg-|text-|hover:)/i;
function isStyleRefTitle(title) {
  return STYLE_REF_PATTERN.test(title.trim());
}
function linkedTitles(titles, ownTitle) {
  const unique = /* @__PURE__ */ new Set();
  for (const title of titles) {
    const trimmed2 = title.trim();
    if (trimmed2 !== "" && trimmed2 !== ownTitle && !isStyleRefTitle(trimmed2)) {
      unique.add(trimmed2);
    }
  }
  return [...unique].sort();
}

// src/roam/identity.ts
var CONTENT_VERSION = 3;
async function fingerprint(content) {
  const encoded = new TextEncoder().encode(`${CONTENT_VERSION}
${content}`);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

// src/roam/render.ts
var INDENT_WIDTH = 3;
var MAX_INDENT_LEVELS = 12;
var MAX_EXCERPT_CHARS = 200;
var INDENTS = Array.from(
  { length: MAX_INDENT_LEVELS + 1 },
  (_, level) => " ".repeat(level * INDENT_WIDTH)
);
var TASK_PATTERN = /^\{\{\[\[(TODO|DONE)\]\]\}\}\s*/i;
var STYLE_MACRO_PATTERN = /(^|\s)#(?:\.|(?:r?c|bc|bg|text)-|hover:)[\w/-]+/gi;
var BLOCK_REF_PATTERN = /\(\(([A-Za-z0-9_-]{4,})\)\)/g;
var HIGHLIGHT_PATTERN = /\^\^([^^]+)\^\^/g;
var SMARTBLOCK_PATTERN = /\{\{([^{}:]+):42SmartBlock:[^{}]*\}\}/g;
var QUERY_PATTERN = /\{\{\[\[query\]\]:\s*\{([^{}]*)\}\}\}/g;
var EMBED_PATTERN = /\{\{(?:\[\[embed\]\]|embed):\s*\(\(([A-Za-z0-9_-]{4,})\)\)\}\}/gi;
var ATTRIBUTE_PATTERN = /^([A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_ .\-\u4e00-\u9fa5]{0,30})::\s+(.+)$/;
var PAGE_ALIAS_PATTERN = /\[([^\]]+)\]\(\[\[([^\]]+)\]\]\)/g;
var BLOCK_ALIAS_PATTERN = /\[([^\]]+)\]\(\(\(([A-Za-z0-9_-]{4,})\)\)\)/g;
var COMPONENT_PATTERN = /\{\{(?:\[\[)?(calc|kanban|pomodoro|word-count|toc|table)(?:\]\])?[^{}]*\}\}/gi;
var CLOZE_PATTERN = /\{\{(?:c\d+::|cloze:\s*)([^}]+)\}\}/gi;
var VIDEO_PATTERN = /\{\{(?:\[\[video\]\]|video):\s*([^{}]+)\}\}/gi;
var AUDIO_PATTERN = /\{\{(?:\[\[audio\]\]|audio):\s*([^{}]+)\}\}/gi;
var DIAGRAM_PATTERN = /\{\{(?:\[\[diagram\]\]|diagram)[^{}]*\}\}/gi;
var COMPONENT_LABELS = {
  calc: "\u{1F9EE} [\u8BA1\u7B97\u7ED3\u679C]",
  kanban: "\u{1F5C2} [\u770B\u677F\u89C6\u56FE]",
  pomodoro: "\u23F1 [\u756A\u8304\u949F]",
  "word-count": "\u{1F522} [\u5B57\u6570\u7EDF\u8BA1]",
  toc: "\u{1F4D1} [\u76EE\u5F55]",
  table: "\u{1F4CA} [\u8868\u683C\u89C6\u56FE]"
};
var LATEX_PATTERN = /(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g;
var MAX_HEADING_LEVEL = 6;
var MAX_BACKLINK_EXCERPT = 120;
var MAX_BACKLINKS = 12;
var BREADCRUMB_FROM_LEVEL = 3;
var BREADCRUMB_DEPTH = 2;
var MAX_BREADCRUMB_CHARS = 40;
function renderPageContentWithUids(page, options = {}) {
  const { roots, childrenOf } = buildTree(page.blocks);
  const blockText = options.blockText ?? collectBlockText([page]);
  const lines = [`# ${normalizeText(page.title)}`, ""];
  const lineUids = [];
  for (const root of roots) {
    renderBlock(root, 0, [], childrenOf, lines, {
      ...options,
      blockText
    }, lineUids);
  }
  return {
    content: `${lines.join("\n").replace(/\n+$/, "")}
`,
    lineUids
  };
}
function renderBlock(block, level, ancestors, childrenOf, lines, options, lineUids) {
  const indent = INDENTS[Math.min(level, MAX_INDENT_LEVELS)];
  const text = normalizeText(block.string);
  const isTask = renderTask(text);
  const breadcrumb = breadcrumbOf(level, ancestors);
  if (block.heading != null && text !== "") {
    const level2 = Math.min(MAX_HEADING_LEVEL, block.heading + 1);
    lines.push(`${"#".repeat(level2)} ${renderText(text, options)}`);
  } else if (text === "") {
    lines.push(`${indent}-`);
  } else if (isTask != null) {
    lines.push(
      `${indent}- [${isTask === "DONE" ? "x" : " "}] [${isTask}] ${breadcrumb}${renderText(text, options)}`
    );
  } else {
    lines.push(`${indent}- ${breadcrumb}${renderText(text, options)}`);
  }
  if (lineUids != null) lineUids.push([lines.length, block.uid]);
  const children = childrenOf.get(block.uid);
  if (children == null) {
    return;
  }
  const path = [...ancestors, block];
  for (const child of children) {
    renderBlock(child, level + 1, path, childrenOf, lines, options, lineUids);
  }
}
function breadcrumbOf(level, ancestors) {
  if (level < BREADCRUMB_FROM_LEVEL || ancestors.length === 0) {
    return "";
  }
  const named = ancestors.filter((block) => block.heading == null).slice(-BREADCRUMB_DEPTH).map((block) => truncate(backlinkExcerpt(block.string))).filter((text) => text !== "");
  return named.length === 0 ? "" : `[${named.join(" > ")}] `;
}
function truncate(text) {
  return text.length <= MAX_BREADCRUMB_CHARS ? text : `${text.slice(0, MAX_BREADCRUMB_CHARS).trimEnd()}\u2026`;
}
function renderTask(text) {
  const match = TASK_PATTERN.exec(text);
  return match == null ? null : match[1].toUpperCase();
}
function renderText(text, options) {
  const { text: held, restore } = protectLatex(text);
  let out = held.replace(TASK_PATTERN, "");
  out = out.replace(/\{\{\[\[(?:TODO|DONE)\]\]\}\}/gi, "");
  out = out.replace(SMARTBLOCK_PATTERN, "\u{1F518} [$1]");
  out = out.replace(QUERY_PATTERN, "\u{1F50D} [Roam Query: $1]");
  out = out.replace(
    COMPONENT_PATTERN,
    (_match, name) => COMPONENT_LABELS[name.toLowerCase()] ?? "\u{1F527} [\u7EC4\u4EF6]"
  );
  out = out.replace(
    CLOZE_PATTERN,
    (_match, answer) => `==${answer.trim()}==`
  );
  out = out.replace(
    VIDEO_PATTERN,
    (_match, url) => `[\u{1F3A5} \u5D4C\u5165\u89C6\u9891](${url.trim()})`
  );
  out = out.replace(
    AUDIO_PATTERN,
    (_match, url) => `[\u{1F3B5} \u5D4C\u5165\u97F3\u9891](${url.trim()})`
  );
  out = out.replace(DIAGRAM_PATTERN, "\u{1F4CA} [\u67B6\u6784/\u6D41\u7A0B\u56FE]");
  out = out.replace(EMBED_PATTERN, (_match, uid) => {
    const target = options.blockText?.get(uid);
    const excerpt = target == null ? "" : excerptOf(target, uid);
    return excerpt === "" ? `\u{1F4E6} [\u5D4C\u5165\u5757: ((${uid}))]` : `\u{1F4E6} [\u5D4C\u5165\u5757] ${excerpt}`;
  });
  out = out.replace(STYLE_MACRO_PATTERN, "$1");
  out = out.replace(HIGHLIGHT_PATTERN, "==$1==");
  out = out.replace(PAGE_ALIAS_PATTERN, "$1 ([[$2]])");
  out = out.replace(BLOCK_ALIAS_PATTERN, "$1 ((($2)))");
  out = toAttribute(out);
  out = dereference(out, options.blockText);
  return restore(out.replace(/\s{2,}/g, " ").trim());
}
function protectLatex(text) {
  const formulas = [];
  const held = text.replace(LATEX_PATTERN, (match) => {
    formulas.push(match);
    return `\uE000${formulas.length - 1}\uE001`;
  });
  return {
    text: held,
    restore: (value) => value.replace(/\uE000(\d+)\uE001/g, (_match, index) => {
      return formulas[Number(index)] ?? "";
    })
  };
}
function toAttribute(text) {
  const match = ATTRIBUTE_PATTERN.exec(text);
  if (match == null) return text;
  const [, key, value] = match;
  return `**${key.trim()}:** ${value.trim()}`;
}
function dereference(text, blockText) {
  if (blockText == null) {
    return text;
  }
  return text.replace(BLOCK_REF_PATTERN, (match, uid) => {
    const target = blockText.get(uid);
    const excerpt = target == null ? "" : excerptOf(target, uid);
    return excerpt === "" ? match : excerpt;
  });
}
function excerptOf(value, ownUid) {
  const text = normalizeText(value).replace(/\{\{\[\[(TODO|DONE)\]\]\}\}/gi, "[$1]").replace(/\{\{[^{}]*\}\}/g, "").replace(BLOCK_REF_PATTERN, "").replace(/\s{2,}/g, " ").trim();
  if (text === "" || text === ownUid) {
    return "";
  }
  return text.length <= MAX_EXCERPT_CHARS ? text : `${text.slice(0, MAX_EXCERPT_CHARS).trimEnd()}\u2026`;
}
function collectBlockText(pages) {
  const text = /* @__PURE__ */ new Map();
  for (const page of pages) {
    for (const [uid, string] of Object.entries(page.refTexts ?? {})) {
      if (string !== "") text.set(uid, string);
    }
  }
  for (const page of pages) {
    for (const block of page.blocks) {
      if (block.string !== "") {
        text.set(block.uid, block.string);
      }
    }
  }
  return text;
}
function normalizeText(value) {
  return value.replace(/\s*\n\s*/g, " ").trim();
}
function buildTree(blocks) {
  const byUid = /* @__PURE__ */ new Map();
  for (const block of blocks) {
    if (!byUid.has(block.uid)) {
      byUid.set(block.uid, block);
    }
  }
  const roots = [];
  const childrenOf = /* @__PURE__ */ new Map();
  for (const block of byUid.values()) {
    const parent = block.parent;
    if (parent != null && parent !== block.uid && byUid.has(parent)) {
      const siblings = childrenOf.get(parent);
      if (siblings == null) {
        childrenOf.set(parent, [block]);
      } else {
        siblings.push(block);
      }
      continue;
    }
    roots.push(block);
  }
  for (const siblings of childrenOf.values()) {
    sortSiblings(siblings);
  }
  sortSiblings(roots);
  return { roots, childrenOf };
}
function sortSiblings(siblings) {
  siblings.sort((a, b) => a.order - b.order || a.uid.localeCompare(b.uid));
}
function renderBacklinks(entries) {
  const seen = /* @__PURE__ */ new Set();
  const unique = entries.filter((entry) => {
    const key = `${entry.title}\0${entry.excerpt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort(
    (a, b) => a.title === b.title ? a.excerpt.localeCompare(b.excerpt) : a.title.localeCompare(b.title)
  );
  if (unique.length === 0) return "";
  const shown = unique.slice(0, MAX_BACKLINKS);
  const lines = shown.map((entry) => {
    const excerpt = truncateExcerpt(entry.excerpt, MAX_BACKLINK_EXCERPT);
    return excerpt === "" ? `- **[[${entry.title}]]**` : `- **[[${entry.title}]]**: ${excerpt}`;
  });
  const label = unique.length > shown.length ? `\u5168\u56FE\u5171\u88AB ${unique.length} \u7BC7\u7B14\u8BB0\u5F15\u7528\uFF0C\u663E\u793A\u524D ${shown.length} \u7BC7` : `\u88AB ${unique.length} \u7BC7\u7B14\u8BB0\u5F15\u7528`;
  return `
### \u{1F517} \u53CD\u5411\u94FE\u63A5 (${label})
${lines.join("\n")}
`;
}
function backlinkExcerpt(text) {
  return text.replace(/\{\{[^{}]*\}\}/g, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\(\([A-Za-z0-9_-]{4,}\)\)/g, " ").replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_BACKLINK_EXCERPT);
}
function truncateExcerpt(value, limit) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}\u2026`;
}

// src/attachments/poll.ts
import { del as del2, upsert } from "@gety-ai/connector-sdk";

// src/native/db.ts
var DATABASE_DIR_RELATIVE = "Library/Application Support/ai.gety/data/database";
var DATA_DIR_DATABASE_RELATIVE = "../../../../database";
var LEGACY_DATA_DIR_DATABASE_RELATIVE = "../../../database";
function resolveRelativePath(base, relative) {
  const windows = /^[A-Za-z]:[\\/]/.test(base) || base.includes("\\") && !base.includes("/");
  const separator = windows ? "\\" : "/";
  const tokens = base.trim().split(/[\\/]+/);
  let drive = "";
  if (windows && /^[A-Za-z]:$/.test(tokens[0] ?? "")) {
    drive = tokens.shift() ?? "";
  }
  const parts = tokens.filter((part) => part !== "" && part !== ".");
  for (const segment of relative.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(segment);
    }
  }
  if (windows) return `${drive}${separator}${parts.join(separator)}`;
  return `${base.trim().startsWith("/") ? "/" : ""}${parts.join(separator)}`;
}
var NATIVE_REQUIRED_COLUMNS = [
  "title",
  "extraction_status",
  "content_format",
  "content"
];
var SchemaDriftError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "SchemaDriftError";
  }
};
function isMissingTableError(error) {
  return error instanceof SchemaDriftError ? false : messageOf(error).includes("no such table");
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function getyDatabasePath(homeOrOptions = Deno.env.get("HOME") ?? "", dataDir = "") {
  const home = typeof homeOrOptions === "string" ? homeOrOptions : homeOrOptions.homeDir ?? "";
  const connectorDataDir = typeof homeOrOptions === "string" ? dataDir : homeOrOptions.dataDir ?? "";
  const fallbackHome = (home || Deno.env.get("HOME") || Deno.env.get("USERPROFILE") || "").trim().replace(/[\\/]+$/, "");
  if (connectorDataDir.trim() !== "") {
    const primary = resolveRelativePath(
      connectorDataDir,
      DATA_DIR_DATABASE_RELATIVE
    );
    const legacyLayout = resolveRelativePath(
      connectorDataDir,
      LEGACY_DATA_DIR_DATABASE_RELATIVE
    );
    const candidates = [primary, legacyLayout];
    if (fallbackHome !== "") {
      candidates.push(`${fallbackHome}/${DATABASE_DIR_RELATIVE}`);
    }
    for (const candidate of candidates) {
      try {
        if (Deno.statSync(candidate).isDirectory) return candidate;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound) && !(error instanceof Deno.errors.PermissionDenied)) {
          throw error;
        }
      }
    }
    return primary;
  }
  return fallbackHome === "" ? "" : `${fallbackHome}/${DATABASE_DIR_RELATIVE}`;
}
function pickDatabase(datasetDir) {
  const standard = `${datasetDir}/gety_data_v1.db`;
  try {
    if (Deno.statSync(standard).isFile) return standard;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  let newest = null;
  let entries;
  try {
    entries = [...Deno.readDirSync(datasetDir)];
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        `Gety database directory does not exist yet (${datasetDir}). Open Gety once so it creates its database.`
      );
    }
    throw error;
  }
  for (const item of entries) {
    if (!item.isFile || !/^gety_data_.*\.db$/.test(item.name)) continue;
    const path = `${datasetDir}/${item.name}`;
    try {
      const mtime = Deno.statSync(path).mtime?.getTime() ?? 0;
      if (newest == null || mtime > newest.mtime) newest = { path, mtime };
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  if (newest == null) {
    throw new Error(
      `Gety database not found in ${datasetDir} (expected gety_data_*.db).`
    );
  }
  return newest.path;
}
async function runSqliteOnce(dbPath, sql) {
  const command = new Deno.Command("sqlite3", {
    args: ["-readonly", "-json", "-cmd", ".timeout 5000", dbPath],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped"
  });
  const child = command.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(sql));
  await writer.close();
  const result = await child.output();
  if (!result.success) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`sqlite3 failed: ${stderr.slice(0, 400)}`);
  }
  const text = new TextDecoder().decode(result.stdout).trim();
  if (text === "") return [];
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`sqlite3 returned non-JSON output: ${text.slice(0, 200)}`);
  }
}
function isSqliteBusyError(error) {
  const message = messageOf(error).toLowerCase();
  return message.includes("database is locked") || message.includes("database table is locked") || message.includes("sqlite_busy");
}
async function runSqliteWithRetry(dbPath, sql, maxAttempts = 3, sleep2 = defaultSleep, once = runSqliteOnce) {
  const attempts = maxAttempts > 0 ? maxAttempts : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await once(dbPath, sql);
    } catch (error) {
      if (!isSqliteBusyError(error) || attempt === attempts) throw error;
      await sleep2(300 * 2 ** (attempt - 1));
    }
  }
  throw new Error("sqlite retry loop exhausted");
}
function parseColumnNames(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  for (const item of value) {
    if (typeof item === "string") {
      names.push(item);
      continue;
    }
    if (item == null || typeof item !== "object") continue;
    const name = item.name;
    if (typeof name === "string") names.push(name);
  }
  return names;
}
function parseNativeRows(value) {
  if (!Array.isArray(value)) return [];
  const rows = [];
  for (const item of value) {
    if (item == null || typeof item !== "object") continue;
    const row = item;
    if (typeof row.title !== "string") continue;
    rows.push({
      title: row.title,
      extraction_status: typeof row.extraction_status === "string" ? row.extraction_status : null,
      content_format: typeof row.content_format === "string" ? row.content_format : null,
      content_length: typeof row.content_length === "number" ? row.content_length : null,
      content: typeof row.content === "string" ? row.content : null
    });
  }
  return rows;
}
function quoteSql(value) {
  return `'${value.replaceAll("'", "''")}'`;
}
async function readNativeRows(sourceId, names, dbPath, run = (sql) => runSqliteWithRetry(dbPath, sql)) {
  if (names.length === 0) return /* @__PURE__ */ new Map();
  if (!/^[A-Za-z0-9_]+$/.test(sourceId)) {
    throw new Error(`Unsafe staging source id: ${sourceId}`);
  }
  const table = `index_idx_${sourceId}`;
  const columns = parseColumnNames(
    await run(`PRAGMA table_info("${table}")`)
  );
  if (columns.length === 0) {
    throw new Error(`no such table: ${table}`);
  }
  const missing = NATIVE_REQUIRED_COLUMNS.filter(
    (column) => !columns.includes(column)
  );
  if (missing.length > 0) {
    throw new SchemaDriftError(
      `Gety index table ${table} schema drift: missing required column(s): ${missing.join(", ")}`
    );
  }
  const list = names.map(quoteSql).join(", ");
  const sql = `SELECT title, extraction_status, content_format, length(content) AS content_length, content FROM "${table}" WHERE title IN (${list})`;
  const rows = parseNativeRows(await run(sql));
  return new Map(rows.map((row) => [row.title, row]));
}
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function asRecord(value) {
  return value != null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function parseJsonRecord(value) {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return asRecord(value);
}
async function findRoamConnectorIds(graph, _dbPath, run = (sql) => runSqliteWithRetry(_dbPath, sql)) {
  if (graph === "") return [];
  const rows = await run(
    "SELECT id, config FROM connectors WHERE type = 'roam'"
  );
  if (!Array.isArray(rows)) return [];
  const ids = /* @__PURE__ */ new Set();
  for (const item of rows) {
    const row = asRecord(item);
    if (row == null || typeof row.id !== "string" || row.id === "") continue;
    const config = parseJsonRecord(row.config);
    if (config?.graph !== graph) continue;
    ids.add(row.id);
  }
  return [...ids].sort();
}
async function listIndexedAttachmentDocIds(connectorId, scope, _dbPath, run = (sql) => runSqliteWithRetry(_dbPath, sql)) {
  if (!/^[A-Za-z0-9_]+$/.test(connectorId)) {
    throw new Error(`Unsafe connector id: ${connectorId}`);
  }
  const table = `index_idx_${connectorId}`;
  let rows;
  try {
    rows = await run(
      `SELECT id, metadata FROM "${table}" WHERE doc_type = 'roam:attachment'`
    );
  } catch (error) {
    if (messageOf(error).includes("no such table")) return [];
    throw error;
  }
  if (!Array.isArray(rows)) return [];
  const ids = /* @__PURE__ */ new Set();
  for (const item of rows) {
    const row = asRecord(item);
    if (row == null || typeof row.id !== "string" || row.id === "") continue;
    if (scope === "all") {
      ids.add(row.id);
      continue;
    }
    const metadata = parseJsonRecord(row.metadata);
    if (metadata?.attachment_kind === "image") ids.add(row.id);
  }
  return [...ids].sort();
}
function createCleanupDatabase(options = {}) {
  return {
    findConnectorIds(graph) {
      const dbPath = pickDatabase(getyDatabasePath(options));
      return findRoamConnectorIds(
        graph,
        dbPath,
        (sql) => runSqliteWithRetry(dbPath, sql)
      );
    },
    listAttachmentDocIds(connectorId, scope) {
      const dbPath = pickDatabase(getyDatabasePath(options));
      return listIndexedAttachmentDocIds(
        connectorId,
        scope,
        dbPath,
        (sql) => runSqliteWithRetry(dbPath, sql)
      );
    }
  };
}

// src/native/cli.ts
var CLI_CANDIDATES = [
  "/Applications/Gety.app/Contents/MacOS/gety",
  "/Applications/Gety.app/Contents/MacOS/Gety"
];
function resolveCliPath(explicit = "") {
  const configured = explicit.trim() || Deno.env.get("GETY_CLI_PATH") || "";
  if (configured !== "") return configured;
  for (const candidate of CLI_CANDIDATES) {
    try {
      if (Deno.statSync(candidate).isFile) return candidate;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return "gety";
}
async function runGety(cliPath, args) {
  const command = new Deno.Command(cliPath, {
    args: [...args],
    stdin: "null",
    stdout: "piped",
    stderr: "piped"
  });
  const result = await command.output();
  if (!result.success) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(
      `gety ${args.join(" ")} failed (${result.code}): ${stderr.slice(0, 400)}`
    );
  }
  const text = new TextDecoder().decode(result.stdout).trim();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
function folderSources(value) {
  const list = Array.isArray(value) ? value : value != null && typeof value === "object" && Array.isArray(value.connectors) ? value.connectors : [];
  const sources = [];
  for (const item of list) {
    if (item == null || typeof item !== "object") continue;
    const row = item;
    if (typeof row.id !== "string" || row.id === "") continue;
    sources.push({
      id: row.id,
      root_path: typeof row.root_path === "string" ? row.root_path : void 0
    });
  }
  return sources;
}

// src/native/engine.ts
var POLL_INTERVAL_MS = 400;
var POLL_DEBOUNCE_MS = 1e3;
async function stagingNameFor(bytes, originalName) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes
  );
  const hash = [...new Uint8Array(digest).slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hash}${extensionOf2(originalName)}`;
}
function extensionOf2(name) {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return match == null ? "" : `.${match[1].toLowerCase()}`;
}
var SOURCE_NAME = "Roam staging (internal)";
function shortPathTag(path) {
  let hash = 2166136261;
  for (let i = 0; i < path.length; i += 1) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const segment = path.split("/").filter((part) => part !== "").at(-1) ?? "staging";
  return `${segment.slice(0, 12)}-${hash.toString(16).slice(0, 6)}`;
}
function createNativeEngine(options) {
  const cliPath = options.cliPath ?? resolveCliPath();
  const gety = options.gety ?? ((args) => runGety(cliPath, args));
  const stagingDir = expandHome(options.stagingDir, options.homeDir);
  const readRows = options.readRows ?? ((sourceId2, names) => readNativeRows(
    sourceId2,
    names,
    pickDatabase(getyDatabasePath({
      homeDir: options.homeDir,
      dataDir: options.dataDir
    }))
  ));
  const sleep2 = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let sourceId = null;
  let ensurePromise = null;
  let sweepPromise = null;
  function ensureSource() {
    if (sourceId != null) return Promise.resolve(sourceId);
    ensurePromise ??= doEnsureSource().finally(() => {
      ensurePromise = null;
    });
    return ensurePromise;
  }
  function sweep() {
    sweepPromise ??= sweepStaging(
      stagingDir,
      Date.now(),
      options.reserved,
      stagingSweepMaxAgeMs(options.waitMs)
    ).catch(() => 0);
    return sweepPromise;
  }
  async function sweepAndPoll() {
    const removed = await sweep();
    if (removed === 0) return;
    const source = await ensureSource();
    await requestPoll(source);
  }
  async function doEnsureSource() {
    await Deno.mkdir(stagingDir, { recursive: true });
    const existing = await findSource();
    if (existing != null) {
      sourceId = existing;
      return existing;
    }
    try {
      sourceId = await addSource(SOURCE_NAME);
    } catch (error) {
      const raced = await findSource();
      if (raced != null) {
        sourceId = raced;
        return raced;
      }
      if (!(error instanceof Error) || !/internal error/i.test(error.message)) {
        throw error;
      }
      sourceId = await addSource(`${SOURCE_NAME} ${shortPathTag(stagingDir)}`);
    }
    return sourceId;
  }
  async function findSource() {
    const list = folderSources(
      await gety(["connector", "list", "--kind", "fs", "--json"])
    );
    const match = list.find(
      (source) => source.root_path != null && samePath(source.root_path, stagingDir)
    );
    return match?.id ?? null;
  }
  async function addSource(name) {
    const added = await gety([
      "connector",
      "add",
      stagingDir,
      "--name",
      name,
      "--json"
    ]);
    const id = added != null && typeof added === "object" ? added.id : null;
    if (typeof id !== "string" || id === "") {
      throw new Error(
        `Could not determine the folder source id for ${stagingDir}.`
      );
    }
    return id;
  }
  let lastPollAt = 0;
  let trailingTimer = null;
  async function runPoll(source) {
    lastPollAt = Date.now();
    await gety(["connector", "poll", source, "--json"]).catch(() => null);
  }
  async function requestPoll(source) {
    const debounce = options.pollDebounceMs ?? POLL_DEBOUNCE_MS;
    const elapsed = Date.now() - lastPollAt;
    if (elapsed < debounce) {
      if (trailingTimer == null) {
        trailingTimer = setTimeout(() => {
          trailingTimer = null;
          void runPoll(source);
        }, Math.max(0, debounce - elapsed));
        try {
          Deno.unrefTimer(trailingTimer);
        } catch {
        }
      }
      return;
    }
    await runPoll(source);
  }
  const waiters = /* @__PURE__ */ new Map();
  const rejected = /* @__PURE__ */ new Map();
  let flushTimer = null;
  let readingSource = "";
  function readOne(source, name) {
    readingSource = source;
    return new Promise((resolve, reject) => {
      const list = waiters.get(name) ?? [];
      list.push(resolve);
      waiters.set(name, list);
      const errors = rejected.get(name) ?? [];
      errors.push(reject);
      rejected.set(name, errors);
      flushTimer ??= setTimeout(() => {
        flushTimer = null;
        void flush();
      }, 0);
    });
  }
  async function flush() {
    const names = [...waiters.keys()];
    if (names.length === 0) return;
    const pending = new Map(waiters);
    const pendingErrors = new Map(rejected);
    waiters.clear();
    rejected.clear();
    let rows;
    try {
      rows = await readRows(readingSource, names).catch((error) => {
        if (isMissingTableError(error)) return /* @__PURE__ */ new Map();
        throw error;
      });
    } catch (error) {
      for (const list of pendingErrors.values()) {
        for (const reject of list) reject(error);
      }
      return;
    }
    for (const [name, resolvers] of pending) {
      const row = rows.get(name) ?? null;
      for (const resolve of resolvers) resolve(row);
    }
  }
  async function waitForRow(source, name) {
    const deadline = Date.now() + options.waitMs;
    let extraction = { status: "pending", text: "" };
    for (; ; ) {
      const row = await readOne(source, name);
      if (row != null) {
        extraction = fromRow(row);
        if (extraction.status !== "pending") break;
      }
      if (options.signal.aborted || Date.now() >= deadline) break;
      await sleep2(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    }
    return extraction;
  }
  async function extract(file) {
    const name = await stagingNameFor(file.bytes, file.name);
    const path = `${stagingDir}/${name}`;
    await Deno.mkdir(stagingDir, { recursive: true });
    await sweepAndPoll();
    let keep = false;
    let source = null;
    let tempPath = null;
    try {
      tempPath = `${path}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
      await Deno.writeFile(tempPath, file.bytes);
      await Deno.rename(tempPath, path);
      tempPath = null;
      source = await ensureSource();
      await requestPoll(source);
      const extraction = await waitForRow(source, name);
      keep = extraction.status === "pending";
      return extraction;
    } finally {
      if (tempPath != null) await removeQuietly(tempPath).catch(() => {
      });
      if (!keep) {
        await removeQuietly(path);
        if (source != null) await requestPoll(source);
      }
    }
  }
  async function extractStaged(name) {
    await sweepAndPoll();
    const path = `${stagingDir}/${name}`;
    const present = await Deno.stat(path).then(() => true).catch(() => false);
    if (!present) return null;
    let keep = false;
    let source = null;
    try {
      source = await ensureSource();
      await requestPoll(source);
      const extraction = await waitForRow(source, name);
      keep = extraction.status === "pending";
      return extraction;
    } finally {
      if (!keep) {
        await removeQuietly(path);
        if (source != null) await requestPoll(source);
      }
    }
  }
  return { extract, extractStaged };
}
function fromRow(value) {
  if (value == null || typeof value !== "object") {
    return { status: "pending", text: "" };
  }
  const row = value;
  const content = typeof row.content === "string" ? row.content.trim() : "";
  if (content !== "") return { status: "completed", text: content };
  const status = typeof row.extraction_status === "string" ? row.extraction_status.toLowerCase() : "";
  if (status.includes("no_text")) return { status: "no_text", text: "" };
  if (status.includes("fail") || status.includes("error")) {
    return { status: "failed", text: "" };
  }
  if (status.includes("full_complete")) return { status: "no_text", text: "" };
  return { status: "pending", text: "" };
}
function samePath(left, right) {
  return left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
}
async function removeQuietly(path) {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
function expandHome(path, home = Deno.env.get("HOME") ?? "") {
  if (!path.startsWith("~")) return path;
  const resolvedHome = (home ?? "").trim().replace(/[\\/]+$/, "") || Deno.env.get("HOME") || Deno.env.get("USERPROFILE") || "";
  return `${resolvedHome}${path.slice(1)}`;
}
var STAGING_SWEEP_GRACE_MS = 60 * 1e3;
function stagingSweepMaxAgeMs(waitMs) {
  return Math.max(0, waitMs) + STAGING_SWEEP_GRACE_MS;
}
var STAGING_MAX_AGE_MS = stagingSweepMaxAgeMs(1e4);
async function sweepExistingStaging(options) {
  const stagingDir = expandHome(options.stagingDir, options.homeDir);
  const info = await Deno.stat(stagingDir).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  });
  if (info == null || !info.isDirectory) return 0;
  const removed = await sweepStaging(
    stagingDir,
    Date.now(),
    options.reserved,
    stagingSweepMaxAgeMs(options.waitMs)
  );
  if (removed === 0) return 0;
  const gety = options.gety ?? ((args) => runGety(resolveCliPath(), args));
  const list = folderSources(
    await gety(["connector", "list", "--kind", "fs", "--json"])
  );
  const match = list.find(
    (source) => source.root_path != null && samePath(source.root_path, stagingDir)
  );
  if (match != null) {
    await gety(["connector", "poll", match.id, "--json"]).catch(() => null);
  }
  return removed;
}
async function sweepStaging(dir, now = Date.now(), keep, maxAgeMs = STAGING_MAX_AGE_MS) {
  let removed = 0;
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile) continue;
      if (typeof keep === "string" ? entry.name === keep : keep?.has(entry.name)) {
        continue;
      }
      const path = `${dir}/${entry.name}`;
      const info = await Deno.stat(path).catch(() => null);
      const mtime = info?.mtime?.getTime();
      if (mtime == null || now - mtime < maxAgeMs) continue;
      await Deno.remove(path).catch(() => {
      });
      removed += 1;
    }
  } catch {
  }
  return removed;
}

// src/extract/text.ts
var DEFAULT_MIN_CHARS = 50;
var DEFAULT_MIN_MEDIAN_CHARS_PER_PAGE = 100;
var DEFAULT_MIN_MEANINGFUL_RATIO = 0.5;
var MAX_REPLACEMENT_RATIO = 0.01;
function judgeText(raw, options = {}) {
  const chars = raw.replace(/\s/g, "").length;
  const pages = options.pages ?? 0;
  const perPage = pages > 0 ? chars / pages : chars;
  const meaningfulRatio = meaningfulShare(raw);
  if (chars < (options.minChars ?? DEFAULT_MIN_CHARS)) {
    return {
      ok: false,
      chars,
      perPage,
      meaningfulRatio,
      detail: `only ${chars} non-space characters`
    };
  }
  if (pages > 0) {
    const median = options.pageChars == null || options.pageChars.length === 0 ? perPage : medianOf(options.pageChars);
    const floor = options.minMedianCharsPerPage ?? DEFAULT_MIN_MEDIAN_CHARS_PER_PAGE;
    if (median < floor) {
      return {
        ok: false,
        chars,
        perPage,
        meaningfulRatio,
        detail: `median ${median.toFixed(0)} chars/page over ${pages} pages`
      };
    }
  }
  if (options.checkLanguage === true) {
    if (meaningfulRatio < DEFAULT_MIN_MEANINGFUL_RATIO) {
      return {
        ok: false,
        chars,
        perPage,
        meaningfulRatio,
        detail: `only ${(meaningfulRatio * 100).toFixed(0)}% of characters form words`
      };
    }
  }
  const replacements = (raw.match(/\uFFFD/g) ?? []).length;
  if (replacements / Math.max(1, raw.length) > MAX_REPLACEMENT_RATIO) {
    return {
      ok: false,
      chars,
      perPage,
      meaningfulRatio,
      detail: `${replacements} replacement characters`
    };
  }
  return {
    ok: true,
    chars,
    perPage,
    meaningfulRatio,
    detail: `${chars} characters`
  };
}
function meaningfulShare(raw) {
  const nonSpace = raw.replace(/\s/g, "");
  if (nonSpace.length === 0) {
    return 0;
  }
  let meaningful = (nonSpace.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) ?? []).length;
  for (const word of raw.match(/[A-Za-z\u00c0-\u024f]{3,}/g) ?? []) {
    meaningful += word.length;
  }
  return meaningful / nonSpace.length;
}
function medianOf(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

// src/attachments/fetch.ts
var MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;
var DEFAULT_MAX_BYTES = MAX_DOWNLOAD_BYTES;
var DOWNLOAD_TIMEOUT_MS = 6e4;
var BodyTooLargeError = class extends Error {
};
function abortReason2(signal) {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof DOMException !== "undefined" && reason instanceof DOMException) {
    return reason;
  }
  return new DOMException("Aborted", "AbortError");
}
function isAbortError(error) {
  return typeof error === "object" && error !== null && error.name === "AbortError";
}
var DOWNLOAD_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept": "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5"
};
async function probeAttachment(url, signal) {
  if (signal.aborted) return null;
  try {
    const response = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
      ])
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {
      });
      return null;
    }
    await response.body?.cancel().catch(() => {
    });
    return validatorOf(response);
  } catch {
    return null;
  }
}
function validatorOf(response) {
  return [
    response.headers.get("etag") ?? "",
    response.headers.get("last-modified") ?? "",
    response.headers.get("content-length") ?? ""
  ].join("|");
}
function isConnectFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /tls|handshake|connect|connection reset|connection refused|broken pipe|ECONNRESET/i.test(message);
}
async function fetchOnce(url, init, signal) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (signal.aborted || !isConnectFailure(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (signal.aborted) throw abortReason2(signal);
    return await fetch(url, init);
  }
}
async function readBodyLimited(response, maxBytes) {
  const body = response.body;
  if (body == null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value == null || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {
        });
        throw new BodyTooLargeError();
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
async function downloadAttachment(url, signal, maxBytes = DEFAULT_MAX_BYTES) {
  if (signal.aborted) throw abortReason2(signal);
  const requestSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  ]);
  let response;
  try {
    response = await fetchOnce(
      url,
      { headers: DOWNLOAD_HEADERS, signal: requestSignal },
      requestSignal
    );
  } catch (error) {
    if (signal.aborted) throw abortReason2(signal);
    return { permanent: false, reason: `download failed: ${messageOf2(error)}` };
  }
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {
    });
    throw abortReason2(signal);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {
    });
    const permanent = response.status === 404 || response.status === 410;
    return { permanent, reason: `HTTP ${response.status}` };
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {
    });
    return {
      permanent: true,
      reason: `${Math.round(declared / 1048576)} MB exceeds the fetch limit`
    };
  }
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  let bytes;
  try {
    bytes = await readBodyLimited(response, maxBytes);
  } catch (error) {
    if (signal.aborted) throw abortReason2(signal);
    if (error instanceof BodyTooLargeError) {
      return { permanent: true, reason: "exceeds the fetch limit" };
    }
    return { permanent: false, reason: `read failed: ${messageOf2(error)}` };
  }
  if (signal.aborted) throw abortReason2(signal);
  if (looksLikeHtml(bytes, mimeType)) {
    return {
      permanent: true,
      reason: "server returned a web page instead of the file"
    };
  }
  return { bytes, fingerprint: validatorOf(response), mimeType };
}
function looksLikeHtml(bytes, mimeType) {
  if (mimeType === "text/html" || mimeType === "application/xhtml+xml") {
    return true;
  }
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<?xml") && head.includes("<html");
}
function messageOf2(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/attachments/staging-name.ts
var MIME_EXTENSIONS = {
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/pjpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  // Named so the log says what the file was, not that it was unknown.
  "application/zip": ".zip",
  "audio/mpeg": ".mp3",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov"
};
var READABLE_EXTENSIONS = /* @__PURE__ */ new Set([
  ".bmp",
  ".csv",
  ".doc",
  ".docx",
  ".gif",
  ".htm",
  ".html",
  ".jpeg",
  ".jpg",
  ".md",
  ".pdf",
  ".png",
  ".pptx",
  ".tif",
  ".tiff",
  ".txt",
  ".webp",
  ".xls",
  ".xlsx"
]);
var EXTENSION_ALIASES = {
  ".jpe": ".jpg",
  ".jfif": ".jpg",
  ".tif": ".tiff"
};
function normalizeExtension(extension) {
  const lower = extension.toLowerCase();
  return EXTENSION_ALIASES[lower] ?? lower;
}
function extensionOfName(name) {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return match == null ? "" : normalizeExtension(`.${match[1]}`);
}
function sniffExtension(bytes) {
  const at = (offset, ...signature) => signature.every((value, index) => bytes[offset + index] === value);
  if (at(0, 137, 80, 78, 71)) return ".png";
  if (at(0, 255, 216, 255)) return ".jpg";
  if (at(0, 71, 73, 70, 56)) return ".gif";
  if (at(0, 37, 80, 68, 70)) return ".pdf";
  if (at(0, 66, 77)) return ".bmp";
  if (at(0, 73, 73, 42, 0) || at(0, 77, 77, 0, 42)) {
    return ".tiff";
  }
  if (at(0, 82, 73, 70, 70) && at(8, 87, 69, 66, 80)) {
    return ".webp";
  }
  if (at(4, 102, 116, 121, 112)) {
    return at(8, 113, 116, 32) ? ".mov" : ".mp4";
  }
  if (at(0, 80, 75, 3, 4)) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
    if (head.includes("word/")) return ".docx";
    if (head.includes("xl/")) return ".xlsx";
    if (head.includes("ppt/")) return ".pptx";
    return ".zip";
  }
  return null;
}
function stagedType(name, mimeType, bytes, kind) {
  const declared = MIME_EXTENSIONS[mimeType.toLowerCase().trim()];
  const sniffed = sniffExtension(bytes);
  const extension = declared ?? sniffed ?? extensionOfName(name) ?? (kind === "image" ? ".jpg" : kind === "pdf" ? ".pdf" : "");
  return { extension, readable: READABLE_EXTENSIONS.has(extension) };
}
function withStagingExtension(name, extension) {
  const base = name.trim().replace(/\.[A-Za-z0-9]{1,8}$/, "");
  return extension === "" ? base : `${base}${extension}`;
}

// src/attachments/extract.ts
var ATTACHMENT_MIN_CHARS = 24;
var ENGINE_RETRY_MS = 2 * 60 * 1e3;
async function extractAttachment(ref, downloaded, settings, signal) {
  const type = stagedType(
    ref.name,
    downloaded.mimeType,
    downloaded.bytes,
    ref.kind
  );
  const kind = extensionKind(type.extension) ?? ref.kind;
  if (kind === "image" && !settings.images) {
    return {
      ok: false,
      reason: settings.enabled ? "engine: images are excluded by ocr_mode" : "engine: extraction is off",
      permanent: false,
      needsOcr: true,
      deferred: true,
      kind: "image",
      blockedByOcrMode: true
    };
  }
  const blocked = scopeProblem(ref, settings, kind);
  if (blocked != null) return blocked;
  const engine = settings.native;
  if (engine == null) return noEngine(kind);
  if (!type.readable) return unreadable(type.extension, kind);
  const name = withStagingExtension(ref.name, type.extension);
  try {
    if (signal.aborted) throw abortReason2(signal);
    const result = await engine.extract({ name, bytes: downloaded.bytes });
    const verdict = settled(result, kind);
    if (verdict != null) return verdict;
    return {
      ...notIndexed(kind),
      stagedName: await stagingNameFor(downloaded.bytes, name)
    };
  } catch (error) {
    if (signal.aborted) throw abortReason2(signal);
    if (error instanceof SchemaDriftError) throw error;
    return engineFailure(error, kind);
  }
}
async function extractStagedAttachment(ref, stagedName, settings, signal) {
  const kind = extensionKind(extensionOfName(stagedName)) ?? ref.kind;
  if (kind === "image" && !settings.images) {
    return {
      ok: false,
      reason: settings.enabled ? "engine: images are excluded by ocr_mode" : "engine: extraction is off",
      permanent: false,
      needsOcr: true,
      deferred: true,
      kind: "image",
      blockedByOcrMode: true
    };
  }
  const blocked = scopeProblem(ref, settings, kind);
  if (blocked != null) return blocked;
  const engine = settings.native;
  if (engine == null) return noEngine(kind);
  try {
    if (signal.aborted) throw abortReason2(signal);
    const result = await engine.extractStaged(stagedName);
    if (result == null) return null;
    return settled(result, kind) ?? { ...notIndexed(kind), stagedName };
  } catch (error) {
    if (signal.aborted) throw abortReason2(signal);
    if (error instanceof SchemaDriftError) throw error;
    return engineFailure(error, kind);
  }
}
function settled(result, kind) {
  if (result.status === "completed") {
    const verdict = judgeText(result.text, { minChars: ATTACHMENT_MIN_CHARS });
    if (!verdict.ok) {
      return {
        ok: false,
        reason: `engine: ${verdict.detail}`,
        permanent: true,
        needsOcr: false,
        kind
      };
    }
    return { ok: true, text: result.text, method: "engine", kind };
  }
  if (result.status === "no_text") {
    return {
      ok: false,
      reason: "engine: the file holds no text",
      permanent: true,
      needsOcr: false,
      kind
    };
  }
  if (result.status === "failed") {
    return {
      ok: false,
      reason: "engine: the engine could not read this file",
      permanent: true,
      needsOcr: false,
      kind
    };
  }
  return null;
}
function scopeProblem(ref, settings, kind = ref.kind) {
  const inScope = kind === "image" ? settings.images : true;
  if (!settings.enabled || !inScope) {
    return {
      ok: false,
      reason: settings.enabled ? "engine: images are excluded by ocr_mode" : "engine: extraction is off",
      permanent: false,
      needsOcr: true,
      deferred: true,
      kind,
      ...settings.enabled && kind === "image" ? { blockedByOcrMode: true } : {}
    };
  }
  return null;
}
function noEngine(kind) {
  return {
    ok: false,
    reason: "engine: the local engine is not available",
    permanent: false,
    needsOcr: true,
    deferred: true,
    ...kind == null ? {} : { kind }
  };
}
function unreadable(extension, kind) {
  return {
    ok: false,
    reason: extension === "" ? "engine: the file type could not be identified" : `engine: no reader for ${extension} files`,
    permanent: true,
    needsOcr: false,
    ...kind == null ? {} : { kind }
  };
}
function notIndexed(kind) {
  return {
    ok: false,
    reason: "engine: the engine has not indexed this file yet",
    permanent: false,
    needsOcr: true,
    retryAfterMs: ENGINE_RETRY_MS,
    ...kind == null ? {} : { kind }
  };
}
function engineFailure(error, kind) {
  return {
    ok: false,
    reason: `engine: ${messageOf3(error)}`,
    permanent: false,
    needsOcr: true,
    retryAfterMs: ENGINE_RETRY_MS,
    ...kind == null ? {} : { kind }
  };
}
function messageOf3(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/attachments/cleanup.ts
import { del } from "@gety-ai/connector-sdk";
var CLEANUP_CHUNK_SIZE = 200;
var CLEANUP_PAGE_BATCH = 40;
async function resolveKinds(state, client) {
  const resolved = /* @__PURE__ */ new Map();
  const ambiguous = [];
  let backfilled = false;
  for (const [docId, record] of Object.entries(state.attachments)) {
    if (record.kind != null) {
      resolved.set(docId, record.kind);
      continue;
    }
    const fromUrl = classifyAttachment(
      record.url,
      attachmentName(record.url)
    );
    if (fromUrl !== "file") {
      resolved.set(docId, fromUrl);
      record.kind = fromUrl;
      backfilled = true;
      continue;
    }
    ambiguous.push(record);
  }
  if (ambiguous.length === 0) return { kinds: resolved, backfilled };
  if (client == null) {
    for (const record of ambiguous) resolved.set(record.docId, "unknown");
    return { kinds: resolved, backfilled };
  }
  const pageUids = [...new Set(ambiguous.map((record) => record.pageUid))];
  const pages = [];
  for (let start = 0; start < pageUids.length; start += CLEANUP_PAGE_BATCH) {
    const batch = pageUids.slice(start, start + CLEANUP_PAGE_BATCH);
    pages.push(
      ...await client.listPages({
        uids: batch,
        limit: Math.max(1, batch.length)
      })
    );
  }
  const byUid = new Map(pages.map((page) => [page.uid, page]));
  const refsByPage = /* @__PURE__ */ new Map();
  for (const page of pages) {
    const byUrl = /* @__PURE__ */ new Map();
    for (const ref of collectAttachments(page)) {
      if (!byUrl.has(ref.url)) byUrl.set(ref.url, ref.kind);
    }
    refsByPage.set(page.uid, byUrl);
  }
  for (const record of ambiguous) {
    const page = byUid.get(record.pageUid);
    if (page == null) {
      resolved.set(record.docId, "orphan");
      continue;
    }
    const kind = refsByPage.get(record.pageUid)?.get(record.url);
    if (kind == null) {
      resolved.set(record.docId, "orphan");
      continue;
    }
    resolved.set(record.docId, kind);
    record.kind = kind;
    backfilled = true;
  }
  return { kinds: resolved, backfilled };
}
function canRunSqlite() {
  try {
    return Deno.permissions.querySync({
      name: "run",
      command: "sqlite3"
    }).state === "granted";
  } catch {
    return true;
  }
}
async function* reconcileAttachments(state, inputs, client, context = {}) {
  if (!inputs.enable_deletes) return;
  const deleteAll = !inputs.extract_attachments || inputs.ocr_mode === "off";
  if (!deleteAll && inputs.ocr_mode !== "pdf") return;
  let changedState = false;
  const targets = /* @__PURE__ */ new Set();
  if (deleteAll) {
    for (const id of state.attachment_docs) targets.add(id);
  } else {
    const { kinds, backfilled } = await resolveKinds(state, client);
    if (backfilled) changedState = true;
    for (const id of state.attachment_docs) {
      const kind = kinds.get(id) ?? "orphan";
      if (kind === "image" || kind === "orphan") targets.add(id);
    }
    for (const [docId, record] of Object.entries(state.attachments)) {
      if (record.emitted === true || record.blockedByOcrMode === true) continue;
      const kind = kinds.get(docId);
      if (kind === "image" || kind === "orphan") {
        delete state.attachments[docId];
        changedState = true;
      }
    }
  }
  const scope = deleteAll ? "all" : "image";
  const graph = (context.graph ?? "").trim();
  const database = context.database ?? (canRunSqlite() ? createCleanupDatabase({
    homeDir: context.homeDir,
    dataDir: context.dataDir
  }) : null);
  if (database != null && graph !== "") {
    try {
      const connectorIds = await database.findConnectorIds(graph);
      if (connectorIds.length === 1) {
        for (const id of await database.listAttachmentDocIds(
          connectorIds[0],
          scope
        )) targets.add(id);
      } else if (connectorIds.length > 1) {
        console.warn(
          "roam: multiple Roam connectors match this graph; skipping DB cleanup fallback"
        );
      }
    } catch (error) {
      console.warn(
        `roam: attachment DB cleanup fallback skipped: ${messageOf(error).slice(0, 200)}`
      );
    }
  }
  const targetIds = [...targets];
  for (let start = 0; start < targetIds.length; start += CLEANUP_CHUNK_SIZE) {
    const chunk = targetIds.slice(start, start + CLEANUP_CHUNK_SIZE);
    for (const id of chunk) delete state.attachments[id];
    refreshAttachmentDocs(state);
    yield {
      updates: chunk.map((id) => del(id)),
      state: structuredClone(state)
    };
  }
  if (targetIds.length === 0 && changedState) {
    yield { updates: [], state: structuredClone(state) };
  }
}

// src/attachments/plan.ts
var LINK_VERSION = 3;
var THIN_TEXT = /^(?:engine|ocr): only (\d+) non-space characters/;
function shorterFloorNowApplies(record) {
  const match = THIN_TEXT.exec(record.error ?? "");
  return match != null && Number(match[1]) >= ATTACHMENT_MIN_CHARS;
}
function planAttachments(refs, state, options) {
  if (!options.enabled) {
    return { pending: [], unchanged: [], removedIds: [], liveIds: [] };
  }
  const byDocId = /* @__PURE__ */ new Map();
  for (const ref of refs) {
    byDocId.set(attachmentDocId(ref.pageUid, ref.url), ref);
  }
  const pending = [];
  const unchanged = [];
  for (const [docId, ref] of byDocId) {
    const record = state.attachments[docId];
    if (record == null) {
      pending.push(ref);
      continue;
    }
    if (record.retryAfter != null && record.retryAfter > options.now) {
      unchanged.push(ref);
      continue;
    }
    if (record.permanent === true && !shorterFloorNowApplies(record)) {
      unchanged.push(ref);
      continue;
    }
    if (record.deferred === true) {
      const awake = ref.kind === "image" ? options.ocrImages ?? options.ocrEnabled : options.ocrEnabled;
      if (awake) {
        pending.push(ref);
      } else {
        unchanged.push(ref);
      }
      continue;
    }
    if ((record.linkVersion ?? 0) < LINK_VERSION) {
      pending.push(ref);
      continue;
    }
    const validator = options.validators.get(ref.url) ?? null;
    if (record.emitted === true && validator != null && validator === record.fingerprint) {
      unchanged.push(ref);
      continue;
    }
    if (record.emitted === true && validator == null && typeof record.fingerprint === "string" && record.fingerprint !== "") {
      unchanged.push(ref);
      continue;
    }
    pending.push(ref);
  }
  return {
    pending,
    unchanged,
    liveIds: [...byDocId.keys()].sort(),
    // Derived from what was actually written, so a file that never produced a
    // document has nothing to delete. Only a complete read can decide that a
    // document is gone.
    removedIds: options.authoritative === true ? state.attachment_docs.filter((id) => !byDocId.has(id)).sort() : []
  };
}

// src/attachments/poll.ts
var FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1e3;
var FIRST_RETRY_MS = 15 * 60 * 1e3;
function cooldownFor(failures, minimumMs = 0) {
  const attempts = failures + 1;
  const stepped = Math.min(
    FAILURE_COOLDOWN_MS,
    FIRST_RETRY_MS * 2 ** (attempts - 1)
  );
  return {
    // A caller that names its own wait ("not indexed yet") knows better than
    // the ladder: the file is fine, the engine just has not caught up.
    retryAfterMs: minimumMs > 0 ? minimumMs : stepped,
    failures: attempts
  };
}
var PROBE_CONCURRENCY = 8;
function engineSettingsFrom(inputs, native) {
  return {
    enabled: inputs.ocr_mode !== "off",
    images: inputs.ocr_mode === "images",
    native
  };
}
function nativeEngineFor(inputs, context, reserved) {
  if (inputs.ocr_mode === "off") {
    return void 0;
  }
  const stagingDir = requireWritableStaging(
    inputs.staging_path,
    context.homeDir
  );
  return createNativeEngine({
    stagingDir,
    waitMs: inputs.native_wait_seconds * 1e3,
    signal: context.signal,
    homeDir: context.homeDir,
    dataDir: context.dataDir,
    reserved
  });
}
function reservedStagedNames(state) {
  const names = /* @__PURE__ */ new Set();
  for (const record of Object.values(state.attachments)) {
    if (record.stagedName != null) names.add(record.stagedName);
  }
  return names;
}
function requireWritableStaging(path, home = Deno.env.get("HOME") ?? "") {
  const dir = expandHome(path, home);
  try {
    Deno.mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw new Error(
      `The local OCR engine cannot use the staging directory "${dir}" (${error.message}). Set "staging_path" to a writable directory such as "~/gety-roam-staging".`
    );
  }
  return dir;
}
function dueRetryRefs(state) {
  const refs = [];
  for (const record of Object.values(state.attachments)) {
    if (record.emitted === true || record.permanent === true) continue;
    refs.push({
      pageUid: record.pageUid,
      url: record.url,
      name: attachmentName(record.url),
      kind: record.kind ?? classifyAttachment(record.url)
    });
  }
  return refs;
}
function canRunStagingCli() {
  try {
    return Deno.permissions.querySync({ name: "run" }).state === "granted";
  } catch {
    return true;
  }
}
async function sweepStagingAtEntry(state, inputs, context) {
  const injected = context.stagingSweep;
  if (injected == null && !canRunStagingCli()) return;
  try {
    await sweepExistingStaging({
      stagingDir: inputs.staging_path,
      homeDir: context.homeDir,
      waitMs: inputs.native_wait_seconds * 1e3,
      reserved: reservedStagedNames(state),
      gety: injected?.gety
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `roam: staging cleanup skipped: ${message.slice(0, 200)}`
    );
  }
}
async function* pollAttachments(state, inputs, attachmentRefs, context, authoritative) {
  if (context.signal.aborted) return;
  yield* reconcileAttachments(state, inputs, context.client, {
    graph: context.graph,
    homeDir: context.homeDir,
    dataDir: context.dataDir,
    database: context.cleanupDatabase
  });
  if (context.signal.aborted) return;
  await sweepStagingAtEntry(state, inputs, context);
  if (context.signal.aborted || !inputs.extract_attachments) {
    return;
  }
  const settings = engineSettingsFrom(
    inputs,
    context.native ?? nativeEngineFor(inputs, context, reservedStagedNames(state))
  );
  const rawRefs = authoritative ? attachmentRefs : [...attachmentRefs, ...dueRetryRefs(state)];
  const refs = rawRefs.map((ref) => {
    const record = state.attachments[attachmentDocId(ref.pageUid, ref.url)];
    return record?.kind != null && record.kind !== ref.kind ? { ...ref, kind: record.kind } : ref;
  });
  const knownUrls = new Set(
    Object.values(state.attachments).map((record) => record.url)
  );
  const pagesByUrl = /* @__PURE__ */ new Map();
  for (const ref of refs) {
    const pages = pagesByUrl.get(ref.url) ?? /* @__PURE__ */ new Set();
    pages.add(ref.pageUid);
    pagesByUrl.set(ref.url, pages);
  }
  const imageUrls = new Set(
    settings.images ? [] : refs.filter((ref) => ref.kind === "image").map((ref) => ref.url)
  );
  const changed = context.changedPages;
  const toProbe = [...new Set(refs.map((ref) => ref.url))].filter((url) => !imageUrls.has(url)).filter((url) => knownUrls.has(url)).filter((url) => {
    if (changed == null) return true;
    for (const page of pagesByUrl.get(url) ?? []) {
      if (changed.has(page)) return true;
    }
    return false;
  });
  const validators = /* @__PURE__ */ new Map();
  await runLimited(toProbe, PROBE_CONCURRENCY, async (url) => {
    if (context.signal.aborted) return;
    const validator = await probeAttachment(url, context.signal);
    if (!context.signal.aborted) validators.set(url, validator);
  });
  if (context.signal.aborted) return;
  const plan = planAttachments(refs, state, {
    enabled: true,
    validators,
    now: Date.now(),
    ocrEnabled: settings.enabled,
    ocrImages: settings.images,
    authoritative
  });
  const deferrable = settings.images ? /* @__PURE__ */ new Set() : new Set(plan.pending.filter((ref) => ref.kind === "image"));
  const actionable = plan.pending.filter((ref) => !deferrable.has(ref));
  const budget = Math.max(1, inputs.attachment_poll_cap);
  const batch = actionable.slice(0, budget);
  const remaining = actionable.length - batch.length;
  const concurrency = Math.min(
    Math.max(1, inputs.attachment_concurrency),
    inputs.max_staging_files
  );
  const maxBytes = inputs.max_file_size_mb * 1024 * 1024;
  let extracted = 0;
  let failed = 0;
  let pending = 0;
  let deferred = 0;
  for (let start = 0; start < batch.length; start += concurrency) {
    if (context.signal.aborted) return;
    const chunk = batch.slice(start, start + concurrency);
    let results;
    try {
      results = await Promise.all(
        chunk.map((ref) => extractOne(ref, state, settings, context, maxBytes))
      );
    } catch (error) {
      if (context.signal.aborted || isAbortError(error)) return;
      throw error;
    }
    if (context.signal.aborted || results.some(
      (result) => result.aborted === true
    )) {
      return;
    }
    const upserts = [];
    for (const result of results) {
      if (result.ok) {
        extracted += 1;
        upserts.push(upsert(result.doc));
      } else if (result.deferred) {
        deferred += 1;
      } else if (result.pending === true) {
        pending += 1;
      } else {
        failed += 1;
      }
    }
    refreshAttachmentDocs(state);
    yield { updates: upserts, state: structuredClone(state) };
  }
  const removedIds = inputs.enable_deletes ? plan.removedIds : [];
  const removed = removedIds.map((id) => del2(id));
  for (const id of removedIds) {
    delete state.attachments[id];
  }
  refreshAttachmentDocs(state);
  if (removed.length > 0) {
    yield { updates: removed };
  }
  if (extracted + failed + deferred + removed.length > 0) {
    console.warn(
      `roam: attachments extracted=${extracted} failed=${failed} deferred=${deferred} remaining=${remaining} unchanged=${plan.unchanged.length} removed=${removed.length}`
    );
  }
}
function backoff(previous, minimumMs) {
  return cooldownFor(previous?.failures ?? 0, minimumMs ?? 0);
}
async function extractOne(ref, state, settings, context, maxBytes) {
  if (context.signal.aborted) {
    return { ok: false, deferred: false, aborted: true };
  }
  const docId = attachmentDocId(ref.pageUid, ref.url);
  const hadRecord = Object.prototype.hasOwnProperty.call(
    state.attachments,
    docId
  );
  const previousRecord = state.attachments[docId];
  const aborted = () => {
    if (hadRecord) state.attachments[docId] = previousRecord;
    else delete state.attachments[docId];
    return { ok: false, deferred: false, aborted: true };
  };
  try {
    const result = await extractOneInner(
      ref,
      state,
      settings,
      context,
      maxBytes
    );
    return context.signal.aborted ? aborted() : result;
  } catch (error) {
    if (context.signal.aborted || isAbortError(error)) return aborted();
    throw error;
  }
}
async function extractOneInner(ref, state, settings, context, maxBytes) {
  const docId = attachmentDocId(ref.pageUid, ref.url);
  const previous = state.attachments[docId];
  const stagedName = previous?.stagedName ?? "";
  let size = previous?.stagedSize ?? 0;
  let result = stagedName === "" ? null : await extractStagedAttachment(ref, stagedName, settings, context.signal);
  let fingerprint2 = previous?.fingerprint ?? "";
  if (result == null) {
    const fetched = await downloadAttachment(
      ref.url,
      context.signal,
      maxBytes
    );
    if ("permanent" in fetched) {
      state.attachments[docId] = {
        pageUid: ref.pageUid,
        url: ref.url,
        docId,
        fingerprint: "",
        kind: previous?.kind ?? ref.kind,
        ...backoff(previous),
        retryAfter: fetched.permanent ? void 0 : Date.now() + backoff(previous).retryAfterMs,
        permanent: fetched.permanent === true ? true : void 0,
        error: fetched.reason
      };
      return { ok: false, deferred: false };
    }
    fingerprint2 = fetched.fingerprint;
    size = fetched.bytes.length;
    result = await extractAttachment(ref, fetched, settings, context.signal);
  }
  if (!result.ok) {
    const kind2 = result.kind ?? previous?.kind ?? ref.kind;
    if (result.deferred) {
      state.attachments[docId] = {
        pageUid: ref.pageUid,
        url: ref.url,
        docId,
        fingerprint: fingerprint2,
        kind: kind2,
        deferred: true,
        ...result.blockedByOcrMode === true ? { blockedByOcrMode: true } : {}
      };
      return { ok: false, deferred: true };
    }
    state.attachments[docId] = {
      pageUid: ref.pageUid,
      url: ref.url,
      docId,
      fingerprint: fingerprint2,
      kind: kind2,
      ...result.permanent ? {} : backoff(previous, result.retryAfterMs),
      retryAfter: result.permanent ? void 0 : Date.now() + backoff(previous, result.retryAfterMs).retryAfterMs,
      permanent: result.permanent === true ? true : void 0,
      error: result.reason,
      // Still queued: keep the name of the copy that is waiting, so the
      // next attempt asks the engine again instead of starting the file
      // from a fresh download.
      ...result.stagedName == null ? {} : {
        stagedName: result.stagedName,
        stagedSize: size
      }
    };
    return {
      ok: false,
      deferred: false,
      pending: result.permanent !== true
    };
  }
  const kind = result.kind ?? ref.kind;
  state.attachments[docId] = {
    pageUid: ref.pageUid,
    url: ref.url,
    docId,
    fingerprint: fingerprint2,
    kind,
    emitted: true,
    linkVersion: LINK_VERSION
  };
  return {
    ok: true,
    method: result.method,
    doc: buildAttachmentDoc({
      ref: { ...ref, kind },
      text: result.text,
      method: result.method,
      pageTitle: context.pageTitles.get(ref.pageUid) ?? "",
      graph: context.graph,
      fileSize: size,
      updatedAtMs: context.pageUpdatedAt.get(ref.pageUid) ?? null,
      openTarget: context.openTarget
    })
  };
}
async function runLimited(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) {
          return;
        }
        await worker(items[index]);
      }
    }
  );
  await Promise.all(runners);
}

// src/sync/backlinks.ts
function emptyIndex() {
  return { page_refs: {}, backlinks: {} };
}
function cloneIndex(index) {
  return {
    page_refs: { ...index?.page_refs ?? {} },
    backlinks: { ...index?.backlinks ?? {} }
  };
}
function outgoingRefs(page) {
  const seen = /* @__PURE__ */ new Set();
  const refs = [];
  for (const block of page.blocks) {
    const excerpt = backlinkExcerpt(block.string);
    for (const uid of block.refs) {
      if (uid === page.uid || seen.has(uid)) continue;
      seen.add(uid);
      refs.push({ uid, excerpt });
    }
  }
  return refs;
}
function applyPage(index, page) {
  for (const target of index.page_refs[page.uid] ?? []) {
    dropRef(index, target, page.uid);
  }
  const refs = outgoingRefs(page);
  if (refs.length === 0) {
    delete index.page_refs[page.uid];
    return;
  }
  index.page_refs[page.uid] = refs.map((ref) => ref.uid);
  for (const ref of refs) {
    const entry = {
      uid: page.uid,
      title: page.title,
      excerpt: ref.excerpt
    };
    index.backlinks[ref.uid] = [...index.backlinks[ref.uid] ?? [], entry];
  }
}
function dropPage(index, uid) {
  for (const target of index.page_refs[uid] ?? []) {
    dropRef(index, target, uid);
  }
  delete index.page_refs[uid];
  delete index.backlinks[uid];
}
function dropRef(index, target, source) {
  const list = index.backlinks[target];
  if (list == null) return;
  const next = list.filter((entry) => entry.uid !== source);
  if (next.length === 0) {
    delete index.backlinks[target];
  } else {
    index.backlinks[target] = next;
  }
}

// src/sync/namespace.ts
function namespaceForQuery(namespace) {
  const trimmed2 = namespace.trim();
  return trimmed2 === "" ? void 0 : trimmed2;
}

// src/sync/pages.ts
var NEW_PAGE_READ_LIMIT = 200;
var PAGE_CHUNK_SIZE = 150;
var YIELD_BATCH_SIZE = 100;
var EDIT_PROBE_LIMIT = 100;
var MAX_REFRESH_PER_POLL = 20;
function isIndexablePage(page, includeDailyNotes) {
  if (!includeDailyNotes && isDailyNoteUid(page.uid)) return false;
  if (page.blocks.length === 0 && isStyleRefTitle(page.title)) return false;
  return true;
}
async function buildPagePlan(pages, options) {
  const snapshot = {};
  const titles = {};
  const seen = [];
  const updates = [];
  const changed = [];
  let watermark = options.watermark;
  let editedWatermark = options.editedWatermark ?? null;
  const blockText = collectBlockText(pages);
  const backlinks = options.rebuildBacklinks ? emptyIndex() : cloneIndex(options.backlinks);
  const read = new Set(pages.map((page) => page.uid));
  const refresh = /* @__PURE__ */ new Set();
  for (const page of pages) {
    const before = options.rebuildBacklinks ? null : new Set(options.backlinks?.page_refs[page.uid] ?? []);
    applyPage(backlinks, page);
    if (before == null) continue;
    for (const target of changedTargets(before, backlinks, page.uid)) {
      if (!read.has(target)) refresh.add(target);
    }
  }
  const titleByUid = new Map(pages.map((page) => [page.uid, page.title]));
  for (const page of pages) {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (!isIndexablePage(page, options.includeDailyNotes)) {
      continue;
    }
    seen.push(page.uid);
    titles[page.uid] = page.title;
    for (const [uid, title] of Object.entries(page.refTitles)) {
      if (title !== "" && titles[uid] === void 0) titles[uid] = title;
    }
    watermark = maxNullable(page.createdAtMs, watermark);
    editedWatermark = maxNullable(page.editedAtMs, editedWatermark);
    const rendered = renderPageContentWithUids(page, { blockText });
    const content = rendered.content + renderBacklinks(backlinks.backlinks[page.uid] ?? []);
    const hash = await fingerprint(pageHashInput(content));
    snapshot[page.uid] = hash;
    if (options.snapshot[page.uid] === hash) {
      continue;
    }
    changed.push(page.uid);
    updates.push(
      upsert2(buildPageDoc({
        page,
        content,
        hash,
        lineUids: rendered.lineUids,
        graph: options.graph,
        openTarget: options.openTarget,
        linkedPages: linkedTitlesFor(
          page,
          titleByUid,
          options.knownTitles ?? {}
        ),
        // Who points here, from the edge index this walk just updated.
        backlinkTitles: (backlinks.backlinks[page.uid] ?? []).map(
          (ref) => ref.title
        )
      }))
    );
  }
  return {
    updates,
    seen,
    snapshot,
    watermark,
    editedWatermark,
    titles,
    backlinks,
    changed,
    refresh: [...refresh]
  };
}
async function* syncGraph(context) {
  if (context.signal.aborted) return;
  if (context.probeNewPages && context.client.capabilities.created !== false) {
    yield* probeNewPages(context);
    return;
  }
  switch (context.state.phase) {
    case "pages":
      yield* readAllPages(context);
      return;
    case "uids":
      yield* readUids(context);
      return;
    default:
      yield* settleDeletions(context);
  }
}
function changedTargets(before, index, pageUid) {
  const after = new Set(index.page_refs[pageUid] ?? []);
  const changed = [];
  for (const uid of before) {
    if (!after.has(uid)) changed.push(uid);
  }
  for (const uid of after) {
    if (!before.has(uid)) changed.push(uid);
  }
  return changed;
}
function indexOf(state) {
  return { page_refs: state.page_refs, backlinks: state.backlinks };
}
async function* readAllPages(context) {
  const { state, inputs, graph, client, signal } = context;
  state.seen = [];
  const namespace = namespaceForQuery(inputs.namespace);
  const uids = await client.listPageUids({
    limit: PAGE_READ_LIMIT,
    namespace
  });
  const pages = [];
  for (let start = 0; start < uids.length; start += PAGE_CHUNK_SIZE) {
    if (signal.aborted) return;
    const chunk = uids.slice(start, start + PAGE_CHUNK_SIZE);
    const read = await client.listPages({
      limit: chunk.length,
      namespace,
      uids: chunk
    });
    if (signal.aborted) return;
    pages.push(...read);
  }
  if (signal.aborted) return;
  const plan = await buildPagePlan(pages, {
    snapshot: state.snapshot,
    watermark: state.created_watermark,
    includeDailyNotes: inputs.include_daily_notes,
    graph,
    openTarget: inputs.open_target,
    knownTitles: state.titles,
    editedWatermark: state.edited_watermark,
    rebuildBacklinks: true,
    signal
  });
  state.snapshot = mergeSnapshots(state.snapshot, plan.snapshot);
  state.page_refs = plan.backlinks.page_refs;
  state.backlinks = plan.backlinks.backlinks;
  state.refresh_uids = [
    .../* @__PURE__ */ new Set([
      ...plan.refresh,
      ...state.refresh_uids.slice(MAX_REFRESH_PER_POLL)
    ])
  ];
  state.seen = plan.seen;
  state.known = mergeUids(state.known, plan.seen);
  state.created_watermark = plan.watermark;
  state.edited_watermark = plan.editedWatermark;
  state.titles = plan.titles;
  state.refresh_uids = [];
  if (signal.aborted) return;
  yield* emitUpdates(plan.updates);
  yield { updates: [], state: { ...state } };
  if (uids.length >= PAGE_READ_LIMIT) {
    state.phase = "uids";
    yield { updates: [], state: { ...state } };
    return;
  }
  yield* finishWalk(context, pages, plan.changed);
}
async function* probeNewPages(context) {
  const { state, inputs, graph, client, signal, homeDir, dataDir } = context;
  const previous = state.created_watermark;
  const namespace = namespaceForQuery(inputs.namespace);
  const window = { limit: NEW_PAGE_READ_LIMIT, namespace };
  let pages;
  try {
    pages = await client.listPages(
      previous == null ? window : { ...window, sinceCreatedMs: previous }
    );
  } catch (error) {
    if (!isAttributeError(error)) {
      throw error;
    }
    pages = await client.listPages(window);
  }
  if (signal.aborted) return;
  const byUid = /* @__PURE__ */ new Map();
  const fresh = pages.filter(
    (page) => previous == null || page.createdAtMs == null || page.createdAtMs > previous
  );
  for (const page of fresh) byUid.set(page.uid, page);
  if (client.capabilities.edited !== false && state.edited_watermark != null) {
    try {
      const edited = await client.listPages({
        limit: EDIT_PROBE_LIMIT,
        namespace,
        sinceEditedMs: state.edited_watermark
      });
      if (edited.length >= EDIT_PROBE_LIMIT) {
        yield* readAllPages(context);
        return;
      }
      for (const page of edited) {
        if (page.editedAtMs != null && page.editedAtMs > (state.edited_watermark ?? 0)) {
          byUid.set(page.uid, page);
        }
      }
    } catch (error) {
      if (!isAttributeError(error)) throw error;
    }
  }
  if (inputs.include_daily_notes) {
    for (const uid of hotDailyNoteUids(/* @__PURE__ */ new Date())) {
      if (byUid.has(uid)) continue;
      try {
        const page = await client.findPage(uid);
        if (page != null) byUid.set(page.uid, page);
      } catch (error) {
        if (!isAttributeError(error)) throw error;
      }
    }
  }
  const refreshQueue = state.refresh_uids.slice(0, MAX_REFRESH_PER_POLL);
  for (const uid of refreshQueue) {
    if (byUid.has(uid)) continue;
    try {
      const page = await client.findPage(uid);
      if (page != null) byUid.set(page.uid, page);
    } catch (error) {
      if (!isAttributeError(error)) throw error;
    }
  }
  if (pages.length >= NEW_PAGE_READ_LIMIT) {
    yield* readAllPages(context);
    return;
  }
  if (signal.aborted) return;
  const plan = await buildPagePlan([...byUid.values()], {
    snapshot: state.snapshot,
    watermark: state.created_watermark,
    includeDailyNotes: inputs.include_daily_notes,
    graph,
    openTarget: inputs.open_target,
    knownTitles: state.titles,
    editedWatermark: state.edited_watermark,
    // A short poll only read a few pages, so its edges are merged into the
    // ones learned before instead of replacing them.
    backlinks: { page_refs: state.page_refs, backlinks: state.backlinks },
    signal
  });
  state.snapshot = mergeSnapshots(state.snapshot, plan.snapshot);
  state.page_refs = plan.backlinks.page_refs;
  state.backlinks = plan.backlinks.backlinks;
  state.refresh_uids = [
    .../* @__PURE__ */ new Set([
      ...plan.refresh,
      ...state.refresh_uids.slice(MAX_REFRESH_PER_POLL)
    ])
  ];
  state.known = mergeUids(state.known, plan.seen);
  state.created_watermark = plan.watermark;
  state.edited_watermark = plan.editedWatermark;
  state.titles = { ...state.titles, ...plan.titles };
  state.seen = [];
  state.phase = "pages";
  if (signal.aborted) return;
  yield* emitUpdates(plan.updates);
  yield { updates: [], state: { ...state } };
  if (signal.aborted) return;
  const posted = [...byUid.values()];
  const eligiblePosted = posted.filter(
    (page) => isIndexablePage(page, inputs.include_daily_notes)
  );
  yield* pollAttachments(
    state,
    inputs,
    eligiblePosted.flatMap((page) => collectAttachments(page)),
    {
      graph,
      signal,
      homeDir,
      dataDir,
      // Titles from the whole graph, not just this poll: a retried record
      // belongs to a page that was not read, and its lineage header must
      // still name that page.
      pageTitles: new Map([
        ...Object.entries(state.titles),
        ...eligiblePosted.map(
          (page) => [page.uid, page.title]
        )
      ]),
      pageUpdatedAt: new Map(
        eligiblePosted.map((page) => [page.uid, page.editedAtMs])
      ),
      openTarget: inputs.open_target,
      // A page this poll read but did not change cannot have gained a file,
      // so nothing on it is worth a probe.
      changedPages: new Set(plan.changed),
      client
    },
    false
  );
}
async function* readUids(context) {
  const uids = await context.client.listPageUids({
    limit: PAGE_READ_LIMIT,
    namespace: namespaceForQuery(context.inputs.namespace)
  });
  context.state.seen = mergeUids(context.state.seen, uids);
  context.state.phase = "uid_prune";
  yield { updates: [], state: { ...context.state } };
}
async function* settleDeletions(context) {
  const { state, inputs } = context;
  const live = new Set(state.seen);
  const deletions = inputs.enable_deletes ? state.known.filter((uid) => !live.has(uid)).sort() : [];
  const gone = new Set(deletions);
  for (const uid of state.known) {
    if (!live.has(uid)) dropPage(indexOf(state), uid);
  }
  state.snapshot = pruneSnapshot(state.snapshot, state.seen);
  state.known = state.known.filter((uid) => !gone.has(uid)).sort();
  state.phase = "pages";
  state.seen = [];
  state.snapshot_authoritative = true;
  state.last_full_scan_poll = state.polls;
  state.refresh_uids = [];
  yield { updates: deletions.map((uid) => del3(uid)), state: { ...state } };
}
async function* finishWalk(context, pages, changed) {
  const { state, inputs, graph, signal, client, homeDir, dataDir } = context;
  const live = new Set(state.seen);
  const deletions = inputs.enable_deletes ? state.known.filter((uid) => !live.has(uid)).sort() : [];
  if (signal.aborted) return;
  if (deletions.length > 0) {
    yield { updates: deletions.map((uid) => del3(uid)), state: { ...state } };
  }
  const gone = new Set(deletions);
  for (const uid of state.known) {
    if (!live.has(uid)) dropPage(indexOf(state), uid);
  }
  state.known = state.known.filter((uid) => !gone.has(uid)).sort();
  state.snapshot = pruneSnapshot(state.snapshot, [...live]);
  const eligiblePages = pages.filter(
    (page) => isIndexablePage(page, inputs.include_daily_notes)
  );
  if (signal.aborted) return;
  const pageTitles = new Map(
    eligiblePages.map((page) => [page.uid, page.title])
  );
  yield* pollAttachments(
    state,
    inputs,
    eligiblePages.flatMap((page) => collectAttachments(page)),
    {
      graph,
      signal,
      homeDir,
      dataDir,
      pageTitles,
      pageUpdatedAt: new Map(
        eligiblePages.map((page) => [page.uid, page.editedAtMs])
      ),
      openTarget: inputs.open_target,
      changedPages: new Set(changed),
      client
    },
    // Every page was read, so an attachment that is no longer referenced can
    // be deleted.
    true
  );
  state.phase = "pages";
  state.seen = [];
  state.snapshot_authoritative = true;
  state.last_full_scan_poll = state.polls;
  yield { updates: [], state: { ...state } };
}
function linkedTitlesFor(page, titleByUid, knownTitles) {
  const titles = [];
  for (const uid of collectRefUids(page)) {
    const title = page.refTitles[uid] ?? titleByUid.get(uid) ?? knownTitles[uid];
    if (title !== void 0) {
      titles.push(title);
    }
  }
  return titles;
}
async function* emitUpdates(updates) {
  for (let index = 0; index < updates.length; index += YIELD_BATCH_SIZE) {
    yield { updates: updates.slice(index, index + YIELD_BATCH_SIZE) };
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

// src/index.ts
var RoamConnector = class extends Connector {
  async *poll() {
    if (this.signal.aborted) return;
    try {
      const inputs = syncInputs(this.config);
      const { graph, apiToken } = requireCredentials(this.config);
      const { state, probeNewPages: probeNewPages2 } = resolveState(this.lastState, inputs);
      const client = createRoamClient({
        graph,
        apiToken,
        // Same object as `state.capabilities`: the client records what the
        // graph accepted on it, and the state persists that in place.
        capabilities: state.capabilities,
        signal: this.signal
      });
      await client.probe();
      if (this.signal.aborted) return;
      yield* syncGraph({
        client,
        inputs,
        graph,
        signal: this.signal,
        state,
        probeNewPages: probeNewPages2,
        homeDir: this.homeDir,
        dataDir: this.dataDir
      });
    } catch (error) {
      if (this.signal.aborted) return;
      throw error;
    }
  }
};
function requireCredentials(config) {
  return {
    graph: requireField(config.graph, "graph"),
    apiToken: requireField(config.api_token, "api_token")
  };
}
function requireField(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Roam connector config field "${field}" is required. Set it in the Gety connector settings.`
    );
  }
  return value.trim();
}
export {
  RoamConnector as default
};
//# sourceMappingURL=main.js.map
