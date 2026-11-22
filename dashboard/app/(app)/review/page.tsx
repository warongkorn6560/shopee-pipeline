import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Download, ExternalLink, FileX } from "lucide-react";
import { CopyButton, ReviewActions } from "@/components/review-controls";
import { Card, FlowTag, InlineError, PageHeader, Pill, Skeleton, cx, type Tone } from "@/components/ui";
import { requireSession } from "@/lib/dal";
import { getVideos } from "@/lib/data";
import { bytes, compact, number, relative, thaiDateTime } from "@/lib/format";
import { summary } from "@/lib/stats";
import { routing } from "@/lib/channels";
import { readDoc } from "@/lib/social";
import { PLATFORMS, explainError, pending } from "@/lib/posting";
import { POSTED_RETENTION_DAYS, VIDEO_RETENTION_DAYS, storeConfigured, type Video, type VideoStatus } from "@/lib/store";

export const metadata: Metadata = { title: "รีวิววิดีโอ" };

const TABS: { key: VideoStatus | "all"; label: string }[] = [
  { key: "review", label: "รอตรวจ" },
  { key: "approved", label: "ผ่านแล้ว" },
  { key: "posted", label: "โพสต์แล้ว" },
  { key: "rejected", label: "ไม่ผ่าน" },
  { key: "all", label: "ทั้งหมด" },
];
const STATUS: Record<VideoStatus, { tone: Tone; label: string }> = {
  review: { tone: "warn", label: "รอตรวจ" },
  approved: { tone: "ok", label: "ผ่านแล้ว" },
  posted: { tone: "ok", label: "โพสต์แล้ว" },
  rejected: { tone: "bad", label: "ไม่ผ่าน" },
};

export default function ReviewPage({ searchParams }: PageProps<"/review">) {
  return (
    <div className="space-y-6">
      <PageHeader
        title="รีวิววิดีโอ"
        subtitle={`ทุกคลิปที่ระบบทำเสร็จจะมาอยู่ที่นี่ (และแจ้งใน Telegram) · ไฟล์เก็บ ${VIDEO_RETENTION_DAYS} วัน · โพสต์ครบแล้ว ${POSTED_RETENTION_DAYS} วัน · ยังค้างบางช่องทาง 90 วัน`}
      />
      <Suspense fallback={<Skeleton className="h-[520px] rounded-2xl" />}>
        <ReviewContent searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function ReviewContent({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireSession();
  const sp = await searchParams;
  const tab = (TABS.find((t) => t.key === sp.status)?.key ?? "review") as VideoStatus | "all";
  const [res, primary, yt] = await Promise.all([
    getVideos(),
    storeConfigured() ? routing().catch(() => ({ primaryId: "", own: {} })) : { primaryId: "", own: {} },
    storeConfigured() ? readDoc().then((d) => Boolean(d.accounts.youtube)).catch(() => false) : false,
  ]);
  if (!res.ok) return <InlineError title="โหลดวิดีโอไม่สำเร็จ" detail={res.error} />;
  const counts = res.value.reduce<Record<string, number>>((m, v) => ((m[v.status] = (m[v.status] ?? 0) + 1), m), {});
  const videos = tab === "all" ? res.value : res.value.filter((v) => v.status === tab);
  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={`/review?status=${t.key}`}
            className={cx(
              "rounded-full border px-3 py-1 text-xs",
              tab === t.key ? "border-ink bg-ink text-surface" : "border-line bg-surface text-ink-2 hover:border-line-strong",
            )}
          >
            {t.label} <span className="tabular opacity-60">{t.key === "all" ? res.value.length : counts[t.key] ?? 0}</span>
          </Link>
        ))}
      </div>
      {videos.length === 0 ? (
        <Card className="px-6 py-14 text-center text-sm text-ink-3">
          {tab === "review" ? "ไม่มีคลิปรอตรวจ — คลิปใหม่จะเข้ามาหลังรอบโพสต์ตามเวลาที่ตั้งไว้" : "ไม่มีคลิปในสถานะนี้"}
        </Card>
      ) : (
        <div className="grid [&>*]:min-w-0 gap-5 md:grid-cols-2 2xl:grid-cols-3">
          {videos.map((v) => <VideoCard key={v.id} v={v} route={primary} youtube={yt} />)}
        </div>
      )}
    </>
  );
}

function VideoCard({ v, route, youtube }: { v: Video; route: { primaryId: string; own: Record<string, string[]> }; youtube: boolean }) {
  const s = STATUS[v.status];
  return (
    <div id={`v-${v.id}`} className="scroll-mt-24 rounded-2xl target:ring-2 target:ring-focus target:ring-offset-2 target:ring-offset-bg">
    <Card as="article" className="flex h-full flex-col overflow-hidden">
      <div className="flex items-start justify-between gap-3 px-5 pt-4">
        <div className="min-w-0">
          <span className="flex items-center gap-1.5">
            <FlowTag flow={v.flow} />
            {v.style && v.style !== "classic" && <span className="rounded bg-surface-2 px-1.5 text-[10px] font-medium text-ink-2">สไตล์ {v.style}</span>}
          </span>
          <h2 className="mt-1.5 line-clamp-2 font-display text-[16px] font-semibold leading-snug text-ink">{v.title || "(ไม่มีชื่อ)"}</h2>
          <p className="mt-0.5 text-xs text-ink-3" title={thaiDateTime(v.createdAt)}>
            {relative(v.createdAt)} · {v.size ? bytes(v.size) : ""}
            {v.stats && (() => {
              const s = summary(v);
              return <span className="text-ink-2" title={`อัปเดต ${relative(v.stats.updatedAt)}`}>{" "}· 👁 {compact(s.views)} · ❤ {compact(s.reactions)}</span>;
            })()}
            {v.cost && (
              <span title={`Claude ${number(v.cost.inputTokens)} token เข้า · ${number(v.cost.outputTokens)} token ออก · เสียง ${number(v.cost.ttsChars)} ตัวอักษร`}>
                {" "}· Claude ${v.cost.claudeUsd.toFixed(2)}
              </span>
            )}
            {v.runUrl && (
              <a href={v.runUrl} target="_blank" rel="noreferrer" className="ml-1 hover:text-ink">· log ↗</a>
            )}
          </p>
        </div>
        <Pill tone={s.tone}>{s.label}</Pill>
      </div>

      <div className="mx-5 mt-3 overflow-hidden rounded-xl bg-black">
        {v.pathname ? (
          <video
            controls
            playsInline
            // Nothing downloads until play: a card used to pull each MP4 just to draw its first frame.
            preload="none"
            poster={v.thumb ? `/api/videos/${v.id}?poster` : undefined}
            src={`/api/videos/${v.id}`}
            className="mx-auto aspect-[9/16] max-h-[520px] w-full max-w-full object-contain"
          />
        ) : (
          <div className="flex aspect-[9/16] max-h-[520px] w-full flex-col items-center justify-center gap-2 text-sm text-white/60">
            <FileX className="size-6" /> ไฟล์หมดอายุแล้ว
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-3 px-5 pt-4 pb-5">
        <div className="rounded-xl border border-line bg-surface-2/60">
          <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
            <span className="eyebrow">แคปชันสำหรับโพสต์</span>
            <CopyButton text={v.caption} label="คัดลอกแคปชัน" />
          </div>
          <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2.5 text-sm text-ink">{v.caption}</p>
        </div>
        {v.link && (
          <div className="flex items-center gap-2 text-sm">
            <span className="text-ink-3">ลิงก์สินค้า</span>
            <a href={v.link} target="_blank" rel="noreferrer" className="min-w-0 truncate text-ink underline decoration-line-strong underline-offset-2">{v.link}</a>
            <CopyButton text={v.link} />
          </div>
        )}
        {v.sources?.length ? (
          <p className="text-xs text-ink-3">แหล่งข้อมูล: {v.sources.join(" · ")}</p>
        ) : null}
        {v.note && <p className="rounded-lg bg-bad-soft px-3 py-2 text-xs text-bad">หมายเหตุ: {v.note}</p>}
        <PostStatus v={v} />
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">
          <ReviewActions id={v.id} status={v.status} canPost={v.flow === "story"} tried={Object.keys(v.published ?? {}).some((k) => (PLATFORMS as readonly string[]).includes(k))} retry={v.flow === "story" ? pending(v, route.primaryId, youtube, route.own) : []} />
          {v.pathname && (
            <a href={`/api/videos/${v.id}`} className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-ink-2 hover:bg-surface-2 hover:text-ink">
              <Download className="size-4" /> ดาวน์โหลด
            </a>
          )}
        </div>
        {v.flow === "shopee" && (
          <p className="flex items-center gap-1.5 text-[11px] text-ink-3">
            <ExternalLink className="size-3" /> Shopee Video ต้องอัปโหลดเองในแอป (ไม่มี API)
          </p>
        )}
      </div>
    </Card>
    </div>
  );
}

const PLATFORM: Record<string, string> = { facebook: "Facebook", instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube", telegram: "Telegram" };

/** Where an approved video was posted (from post-video.yml's report). */
function PostStatus({ v }: { v: Video }) {
  const results = Object.entries(v.published ?? {}).filter(([k]) => k in PLATFORM && k !== "telegram");
  if (!results.length) {
    if (v.status !== "approved" || !v.postRequestedAt) return null;
    return <p className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-ink-2">กำลังโพสต์… สั่งไว้ {relative(v.postRequestedAt)}</p>;
  }
  return (
    <ul className="flex flex-wrap gap-1.5 text-xs">
      {results.map(([k, r]) => {
        const rec = (r && typeof r === "object" ? r : {}) as { error?: unknown; skipped?: unknown; note?: unknown };
        const err = rec.error !== undefined ? String(rec.error) : null;
        const skipped = rec.skipped !== undefined;
        const why = err ? explainError(k, err) : skipped ? explainError(k, String(rec.skipped)) : rec.note === "private_until_audit" ? "ขึ้นแบบส่วนตัวจนกว่า YouTube จะอนุมัติแอป" : null;
        return (
          <li key={k} title={err ?? undefined}>
            <Pill tone={err ? "bad" : skipped ? "idle" : "ok"}>{PLATFORM[k]} {err ? "✗" : skipped ? "–" : "✓"}</Pill>
            {why && <span className={cx("ml-1.5", err ? "text-bad" : "text-ink-3")}>{why}</span>}
          </li>
        );
      })}
    </ul>
  );
}
