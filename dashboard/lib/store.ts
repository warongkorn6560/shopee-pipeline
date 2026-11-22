import "server-only";
import { BlobPreconditionFailedError, get, issueSignedToken, presignUrl, put, del } from "@vercel/blob";

// The dashboard's own data lives as JSON documents in the private Blob
// store "pipeline-data", next to the rendered videos:
//   data/products.json  data/stories.json  data/videos.json  data/channels.json   videos/<id>.mp4
// Writes are optimistic: read with an ETag, write with ifMatch, retry on conflict.

export type ProductStatus = "New" | "Ready" | "Producing" | "Posted" | "Failed" | "Hold";
export type StoryStatus = "Ready" | "Producing" | "Done" | "Posted" | "Failed" | "Hold";
export type VideoStatus = "review" | "approved" | "rejected" | "posted";

export interface Product {
  id: string;
  name: string;
  price: string;
  commission: string;
  sales: string;
  url: string;
  image: string;
  notes: string;
  status: ProductStatus;
  source: "sheet" | "csv" | "manual";
  lastError?: string;
  videoId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Story {
  id: string;
  topic: string;
  angle: string;
  status: StoryStatus;
  title?: string;
  runUrl?: string;
  published?: string;
  lastError?: string;
  videoId?: string;
  channelId?: string; // unset = the primary channel
  source: "sheet" | "manual" | "auto";
  createdAt: string;
  updatedAt: string;
}

export interface Video {
  id: string;
  flow: "shopee" | "story";
  refId: string;
  title: string;
  pathname: string | null; // null once the file has expired
  thumb?: boolean;         // a JPG poster sits beside the MP4 (same path, .jpg)
  size: number;
  caption: string;
  reviewText: string;
  link?: string;
  sources?: string[];
  status: VideoStatus;
  note?: string;
  runUrl?: string;
  published?: Record<string, unknown>;
  cost?: VideoCost;
  stats?: VideoStats;
  statsHistory?: StatsPoint[]; // one point per stats run (≤ 1/hour), newest last
  style?: string; // editing style the pipeline picked (STORY_STYLE_MIX), e.g. "classic" / "reaction"
  channelId?: string; // story videos: the page it was made for (unset = primary)
  postRequestedAt?: string; // approve → post-video.yml dispatched
  createdAt: string;
  reviewedAt?: string;
}

/** Views and reactions per platform, refreshed by stats.yml every 6h. */
export interface VideoStats {
  facebook?: { plays?: number; likes?: number; comments?: number; shares?: number };
  instagram?: { views?: number; reach?: number; likes?: number; comments?: number; shares?: number; saved?: number };
  youtube?: { views?: number; likes?: number; comments?: number };
  totalViews: number;
  engagement: number;
  updatedAt: string;
}

/** Views per platform at one moment, for the growth charts. */
export interface StatsPoint { t: string; fb: number; ig: number; yt: number }

/** What one video cost to make, as reported by the pipeline. */
export interface VideoCost {
  inputTokens: number;
  outputTokens: number;
  claudeUsd: number;
  ttsChars: number;
}

/** A page the story flow publishes to, with its own content settings. */
export interface ChannelInstagram {
  id: string;
  username: string;
  tokenEnc: string; // 60-day long-lived token, sealed; refreshed by the daily cron
  expiresAt: string;
  connectedAt: string;
}

export interface Channel {
  id: string;
  platform: "facebook" | "instagram"; // instagram = an IG-only channel (no Facebook page)
  pageId: string; // Facebook page id, or the IG user id for an IG-only channel
  name: string;
  theme: string; // STORY_THEME value
  seriesName: string; // "" = the theme's default
  niche: string; // "" = the theme's default
  publishMode: "review" | "auto";
  postHours?: number[]; // Bangkok hours, 1–3; empty = STORY_POST_HOURS
  enabled: boolean;
  tokenEnc: string; // page token, AES-GCM sealed (lib/channels.ts); "" for IG-only
  instagram?: ChannelInstagram; // this channel's own IG account, used instead of the global one
  connectedAt: string;
  updatedAt: string;
}

type Collections = { products: Product; stories: Story; videos: Video; channels: Channel };
type Name = keyof Collections;

const path = (name: Name) => `data/${name}.json`;
export const VIDEO_RETENTION_DAYS = 30;

export function storeConfigured(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

// Last body seen per file, kept for the life of the server instance. Reads still go to origin
// (always fresh), but ask "changed since this ETag?" so an unchanged file costs a 304, not a
// re-download: videos.json alone is ~2.4 MB and every page view, refresh and pipeline call reads it.
const bodies = new Map<string, { etag: string; text: string }>();

async function readText(pathname: string): Promise<{ text: string; etag: string } | null> {
  const hit = bodies.get(pathname);
  const res = await get(pathname, { access: "private", useCache: false, ...(hit ? { ifNoneMatch: hit.etag } : {}) });
  if (res?.statusCode === 304 && hit) return hit;
  if (!res || res.statusCode !== 200) return null;
  // Compressed responses carry a weak ETag (W/"…"); conditional writes need the strong form.
  const fresh = { text: await new Response(res.stream).text(), etag: res.blob.etag.replace(/^W\//, "") };
  bodies.set(pathname, fresh);
  return fresh;
}

async function read<N extends Name>(name: N): Promise<{ items: Collections[N][]; etag: string | null }> {
  const res = await readText(path(name));
  if (!res) return { items: [], etag: null };
  const doc = JSON.parse(res.text) as { items?: Collections[N][] };
  return { items: doc.items ?? [], etag: res.etag };
}

export async function list<N extends Name>(name: N): Promise<Collections[N][]> {
  return (await read(name)).items;
}

/** Apply `fn` to the collection and save it, retrying if someone else wrote first. */
export async function mutate<N extends Name, R>(
  name: N,
  fn: (items: Collections[N][]) => R,
): Promise<R> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { items, etag } = await read(name);
    const result = fn(items);
    try {
      await put(path(name), JSON.stringify({ items }), {
        access: "private",
        contentType: "application/json",
        cacheControlMaxAge: 60,
        ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false }),
      });
      return result;
    } catch (e) {
      const conflict = e instanceof BlobPreconditionFailedError || /precondition|etag mismatch|already exists/i.test(String(e));
      if (!conflict || attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, 120 + Math.random() * 300));
    }
  }
  throw new Error("unreachable");
}

// Small key/value doc for pipeline bookkeeping (e.g. the last budget notice day).
const STATE = "data/state.json";

export async function readState(): Promise<Record<string, string>> {
  const res = await readText(STATE);
  return res ? (JSON.parse(res.text) as Record<string, string>) : {};
}

export async function writeState(patch: Record<string, string>): Promise<void> {
  const state = { ...(await readState()), ...patch };
  await put(STATE, JSON.stringify(state), { access: "private", contentType: "application/json", allowOverwrite: true, cacheControlMaxAge: 60 });
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 10);
}

export const now = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// Video files
// ---------------------------------------------------------------------------
export async function presignedUpload(pathname: string): Promise<string> {
  const token = await issueSignedToken({
    pathname,
    operations: ["put"],
    validUntil: Date.now() + 30 * 60_000,
    allowedContentTypes: ["video/mp4", "image/jpeg", "application/json"],
    maximumSizeInBytes: 200 * 1024 * 1024,
  });
  const { presignedUrl } = await presignUrl(token, {
    operation: "put", pathname, access: "private", allowOverwrite: true, addRandomSuffix: false,
  });
  return presignedUrl;
}

export const posterPath = (mp4: string) => mp4.replace(/\.mp4$/, ".jpg");

export async function presignedPlayback(pathname: string, minutes = 120): Promise<string> {
  const token = await issueSignedToken({
    pathname, operations: ["get"], validUntil: Date.now() + minutes * 60_000,
  });
  return (await presignUrl(token, { operation: "get", pathname, access: "private" })).presignedUrl;
}

/** Delete video files older than the retention window; keeps their records. */
// Storage guard. A clip keeps its MP4 while it may still need posting somewhere:
//   posted everywhere → 7 days · posted but a platform failed/skipped (e.g. TikTok
//   awaiting app review) → 90 days · never posted → 30 days.
// The store never grows past STORE_CAP_BYTES; fully posted clips go first, then the oldest.
export const POSTED_RETENTION_DAYS = 7;
const PARTIAL_RETENTION_DAYS = 90;
const STORE_CAP_BYTES = 4 * 1024 ** 3;

const results = (v: Video) => Object.values(v.published ?? {}).filter((r) => r && typeof r === "object") as Record<string, unknown>[];
const wasPosted = (v: Video) => v.status === "posted" || results(v).some((r) => !("error" in r) && !("skipped" in r));
const hasPending = (v: Video) => results(v).some((r) => "error" in r || "skipped" in r);

function keepDays(v: Video): number {
  if (!wasPosted(v)) return VIDEO_RETENTION_DAYS;
  return hasPending(v) ? PARTIAL_RETENTION_DAYS : POSTED_RETENTION_DAYS;
}

export async function expireOldVideos(): Promise<number> {
  const now = Date.now();
  const files = (await list("videos")).filter((v) => v.pathname).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const stale = files.filter((v) => now - Date.parse(v.createdAt) > keepDays(v) * 86_400_000);
  let total = files.filter((v) => !stale.includes(v)).reduce((t, v) => t + (v.size || 0), 0);
  const evictOrder = [
    ...files.filter((v) => wasPosted(v) && !hasPending(v)),
    ...files.filter((v) => wasPosted(v) && hasPending(v)),
    ...files.filter((v) => !wasPosted(v)),
  ];
  for (const v of evictOrder) {
    if (total <= STORE_CAP_BYTES) break;
    if (stale.includes(v) || v.status === "review") continue;
    stale.push(v);
    total -= v.size || 0;
  }
  if (!stale.length) return 0;
  await del(stale.flatMap((v) => (v.thumb ? [v.pathname!, posterPath(v.pathname!)] : [v.pathname!])));
  await mutate("videos", (items) => {
    for (const v of items) if (stale.some((s) => s.id === v.id)) v.pathname = null;
  });
  return stale.length;
}
