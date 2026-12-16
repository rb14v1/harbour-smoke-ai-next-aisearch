import crypto from "node:crypto";
import { AzureKeyCredential, SearchClient, SearchIndexClient } from "@azure/search-documents";
import { AzureOpenAI } from "openai";

export const dynamic = "force-dynamic"; // never run at build time: needs the services

const env = process.env;
const TEXT = "harbour smoke test";
const OTHER = "an unrelated sentence about the weather";
// BUILD's smoke run sets the key to "placeholder": no real call there
const real = () => Boolean(env.AZURE_OPENAI_ENDPOINT && env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_API_KEY !== "placeholder");
const need = (name) => env[name] || Promise.reject(new Error(`${name} is not set`));
let client;
const azure = () => (client ??= new AzureOpenAI({ endpoint: env.AZURE_OPENAI_ENDPOINT, apiKey: env.AZURE_OPENAI_API_KEY, apiVersion: env.AZURE_OPENAI_API_VERSION || "2024-10-21" }));

// [vector, embedder]: Azure OpenAI when configured, else a deterministic 8-dim hash vector.
async function embed(text) {
  if (!real()) return [[...crypto.createHash("sha256").update(text).digest().subarray(0, 8)].map((b) => b / 127.5 - 1), "fake"];
  const r = await azure().embeddings.create({ model: await need("AZURE_OPENAI_EMBEDDING_DEPLOYMENT"), input: text });
  return [r.data[0].embedding, "azure_openai"];
}

async function chat(prompt) {
  if (!real()) return "skipped";
  const r = await azure().chat.completions.create({ model: await need("AZURE_OPENAI_CHAT_DEPLOYMENT"), messages: [{ role: "user", content: prompt }], max_tokens: 5 });
  return r.choices[0]?.message?.content || "(empty)";
}

// Create the index if missing (vector dims = embedder dims), upload 2 docs, run a vector query: the nearest text.
async function searchRoundtrip(endpoint, key, base, vector, embedder) {
  const index = `${base}-smoke-${embedder}`; // one index per embedder: the vector sizes differ
  const cred = new AzureKeyCredential(key);
  const indexes = new SearchIndexClient(endpoint, cred);
  let exists = false;
  for await (const name of indexes.listIndexesNames()) exists ||= name === index;
  if (!exists) {
    await indexes.createIndex({
      name: index,
      fields: [
        { name: "id", type: "Edm.String", key: true },
        { name: "content", type: "Edm.String", searchable: true },
        { name: "embedding", type: "Collection(Edm.Single)", searchable: true, vectorSearchDimensions: vector.length, vectorSearchProfileName: "vp" },
      ],
      vectorSearch: { algorithms: [{ name: "hnsw", kind: "hnsw" }], profiles: [{ name: "vp", algorithmConfigurationName: "hnsw" }] },
    });
  }
  const search = new SearchClient(endpoint, index, cred);
  const [other] = await embed(OTHER);
  await search.mergeOrUploadDocuments([{ id: "1", content: TEXT, embedding: vector }, { id: "2", content: OTHER, embedding: other }]);
  for (let i = 0; i < 10; i++) { // new documents become searchable a moment after the upload
    const found = await search.search("", { top: 1, vectorSearchOptions: { queries: [{ kind: "vector", vector, kNearestNeighborsCount: 1, fields: ["embedding"] }] } });
    for await (const hit of found.results) return hit.document.content;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the vector query returned nothing after 10 s");
}

export async function GET() {
  const { AZURE_SEARCH_ENDPOINT: endpoint, AZURE_SEARCH_KEY: key, AZURE_SEARCH_INDEX: index } = env;
  if (!endpoint || !key || !index) return Response.json({ ok: false, error: "AZURE_SEARCH_ENDPOINT, AZURE_SEARCH_KEY and AZURE_SEARCH_INDEX must be set" }, { status: 500 });
  try {
    const [vector, embedder] = await embed(TEXT);
    const answer = await chat("Reply with one word: ok");
    if (key === "placeholder" || endpoint.includes(".invalid")) return Response.json({ ok: true, embedder, chat: answer, search: "skipped (placeholder)", dims: vector.length });
    const nearest = await searchRoundtrip(endpoint, key, index, vector, embedder);
    return Response.json({ ok: nearest === TEXT, embedder, chat: answer, search: "azure_ai_search", dims: vector.length, nearest });
  } catch (err) {
    return Response.json({ ok: false, error: String(err) }, { status: 500 });
  }
}
