/**
 * Free-model discovery probe.
 *
 * `verify-models.ts` answers "are the models we shipped still there?". This
 * answers the inverse question, which is the one that matters when the pool has
 * emptied: "which of today's free models can actually serve a review under the
 * default strict privacy mode?"
 *
 * ## Why this needs a live request
 *
 * OpenRouter's per-endpoint privacy metadata is management-key only, so ZDR
 * eligibility cannot be read from `GET /api/v1/models`. It has to be measured by
 * sending `provider.zdr: true` and seeing whether an endpoint exists. The
 * catalog's `supported_parameters` is a union across endpoints and is also
 * known to be wrong in both directions, so capability is measured per mode too.
 *
 * ## Budget
 *
 * One request per advertised mode, strongest first, stopping at the first
 * success. Most models advertise one or two modes, so a full sweep of the free
 * catalog costs well under the 50-request daily allowance. `ONLY` narrows the
 * sweep when re-checking a shortlist.
 *
 * Run with `npm run discover-models` and `OPENROUTER_API_KEY` set.
 */

const CATALOG_URL = "https://openrouter.ai/api/v1/models";
const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

type Mode = "STRUCTURED" | "JSON_OBJECT" | "PROMPT_JSON";

interface CatalogEntry {
  readonly id: string;
  readonly context_length?: number;
  readonly pricing?: { readonly prompt?: string; readonly completion?: string };
  readonly supported_parameters?: readonly string[];
}

interface ModelResult {
  readonly id: string;
  readonly contextLength: number | null;
  readonly advertised: readonly Mode[];
  /** Best mode that answered under the selected policy, or null. */
  readonly mode: Mode | null;
  readonly policyDenied: boolean;
  readonly detail: string;
}

const MODE_STRENGTH: readonly Mode[] = ["STRUCTURED", "JSON_OBJECT", "PROMPT_JSON"];

/**
 * `ZDR=true` (the default) asks for a zero-retention endpoint. `ZDR=false` keeps
 * `data_collection: "deny"` but drops the zero-retention requirement, which is
 * the no-training policy strict mode uses after the free catalog lost every ZDR
 * endpoint on 2026-12-05.
 */
const USE_ZDR = (process.env["ZDR"] ?? "true") !== "false";

function candidateModes(entry: CatalogEntry): Mode[] {
  const params = new Set(entry.supported_parameters ?? []);
  return MODE_STRENGTH.filter((mode) => {
    if (mode === "STRUCTURED") return params.has("structured_outputs");
    if (mode === "JSON_OBJECT") return params.has("response_format");
    return true;
  });
}

function responseFormat(mode: Mode): Record<string, unknown> | undefined {
  if (mode === "PROMPT_JSON") return undefined;
  if (mode === "JSON_OBJECT") return { type: "json_object" };
  return {
    type: "json_schema",
    json_schema: {
      name: "probe",
      strict: true,
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  };
}

function requestBody(model: string, mode: Mode): Record<string, unknown> {
  const format = responseFormat(mode);
  return {
    model,
    messages: [
      {
        role: "user",
        content:
          'Reply with a JSON object containing a single key "ok" set to true. Output JSON only.',
      },
    ],
    max_tokens: 32,
    temperature: 0,
    provider: {
      data_collection: "deny",
      max_price: { prompt: "0", completion: "0", request: "0" },
      ...(USE_ZDR ? { zdr: true } : {}),
    },
    ...(format === undefined ? {} : { response_format: format }),
  };
}

function isPolicyRejection(text: string): boolean {
  return /data policy|zero data retention|zdr/i.test(text);
}

async function call(
  key: string,
  model: string,
  mode: Mode,
): Promise<{ status: number; text: string }> {
  const response = await fetch(CHAT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(requestBody(model, mode)),
  });
  return { status: response.status, text: await response.text() };
}

async function probe(key: string, entry: CatalogEntry): Promise<ModelResult> {
  const advertised = candidateModes(entry);
  let policyDenied = false;
  let lastDetail = "no mode attempted";

  for (const mode of advertised) {
    let result: { status: number; text: string };
    try {
      result = await call(key, entry.id, mode);
    } catch (error) {
      return {
        id: entry.id,
        contextLength: entry.context_length ?? null,
        advertised,
        mode: null,
        policyDenied,
        detail: `request failed: ${(error as Error).message}`,
      };
    }

    if (result.status === 200) {
      return {
        id: entry.id,
        contextLength: entry.context_length ?? null,
        advertised,
        mode,
        policyDenied,
        detail: USE_ZDR ? "answered under zdr:true" : "answered under data_collection:deny",
      };
    }

    if (result.status === 404 && isPolicyRejection(result.text)) {
      policyDenied = true;
      lastDetail = `404 policy rejection (${mode})`;
      continue;
    }

    lastDetail = `${result.status} ${result.text.replace(/\s+/g, " ").slice(0, 160)} (${mode})`;
  }

  return {
    id: entry.id,
    contextLength: entry.context_length ?? null,
    advertised,
    mode: null,
    policyDenied,
    detail: lastDetail,
  };
}

function summary(results: readonly ModelResult[]): string {
  const policy = USE_ZDR ? "zdr:true" : "data_collection:deny";
  const usable = results.filter((r) => r.mode !== null);
  const lines: string[] = [
    `checked ${results.length} free model(s); ${usable.length} answered under ${policy}`,
    "",
    "| model | ctx | advertised | result | mode |",
    "| --- | ---: | --- | --- | --- |",
  ];
  for (const r of results) {
    lines.push(
      `| \`${r.id}\` | ${r.contextLength ?? "?"} | ${r.advertised.join(", ")} | ` +
        `${r.mode === null ? (r.policyDenied ? "policy denied" : "no answer") : "OK"} | ` +
        `${r.mode ?? "—"} |`,
    );
  }
  const failures = results.filter((r) => r.mode === null && !r.policyDenied);
  if (failures.length > 0) {
    lines.push("", "### Failures", "");
    for (const r of failures) lines.push(`- \`${r.id}\`: ${r.detail}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const key = process.env["OPENROUTER_API_KEY"];
  if (!key) {
    console.error("OPENROUTER_API_KEY is required");
    process.exitCode = 1;
    return;
  }

  const response = await fetch(CATALOG_URL);
  if (!response.ok) {
    console.error(`catalog request failed: ${response.status}`);
    process.exitCode = 1;
    return;
  }
  const payload = (await response.json()) as { data?: CatalogEntry[] };
  const only = (process.env["ONLY"] ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

  const free = (payload.data ?? []).filter(
    (entry) =>
      entry.id.endsWith(":free") &&
      entry.pricing?.prompt === "0" &&
      entry.pricing.completion === "0",
  );
  const targets = only.length > 0 ? free.filter((entry) => only.includes(entry.id)) : free;

  if (targets.length === 0) {
    console.error("no matching free models in the catalog");
    process.exitCode = 1;
    return;
  }

  const results: ModelResult[] = [];
  for (const entry of targets) {
    process.stderr.write(`probing ${entry.id} ... `);
    const result = await probe(key, entry);
    results.push(result);
    process.stderr.write(`${result.mode ?? "no"} (${result.detail})\n`);
    // Space requests out: a burst is the easiest way to turn a probe into a
    // rate-limit measurement of our own making.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }

  const report = summary(results);
  console.log(report);
  console.log("\nJSON: " + JSON.stringify(results));

  const stepSummary = process.env["GITHUB_STEP_SUMMARY"];
  if (stepSummary) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(stepSummary, `### Strict-mode model discovery\n\n${report}\n`);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
