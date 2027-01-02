"""
"toon3d" style: the fair-play mystery script (same writer, hook rule and recurring detective as mystery3d)
acted out by a small stylized 3D world that the pipeline renders itself — no paid image or video API.

The world lives in story/toon3d/ (three.js scene + a headless-Chromium renderer on software WebGL, so it
runs on a CPU-only GitHub runner). This module turns a MysteryPlan and the narration timing into a render
job (set, suspects' looks, one camera shot per beat) and returns one mp4 per beat for mystery3d_render,
which adds the subtitles, evidence tags, countdown and sound.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import time
from pathlib import Path

from ..config import ENV, FPS, TOON3D_LOOK
from .mystery import MysteryPlan
from .mystery3d import FORMAT_NOTES, write_mystery3d

TOON_DIR = Path(__file__).parent / "toon3d"
SETS = ("office", "apartment", "cafe")
SET_FOR = {"office": "office", "school": "office", "apartment": "apartment", "mansion": "apartment",
           "forest": "apartment", "cafe": "cafe", "train": "cafe", "street": "cafe"}
TOON_NOTES = FORMAT_NOTES + """
- setting must be "office", "apartment" or "cafe" (the series has these three sets).
- Clue objects should be one of: key, clock, footprint, cup, phone, letter, umbrella, ring, photo, door,
  light, car, plate (a dish/bowl of food), receipt (a bill or order slip) — pick clue_icon to match exactly
  what the narration shows."""

SKINS = (0xF0C8A0, 0xE9B98F, 0xD9A47A, 0xC68B62, 0xB07650)
HAIRS = (0x15110F, 0x2B1D16, 0x4A3226, 0x6B6B70, 0x1F1A2E)
TOPS = (0xB03A2E, 0x2E6FB0, 0x3A8F5A, 0x7B4FA8, 0xD9862B, 0x2F8F8F, 0xC94F7C, 0x5C6B2E)
BOTTOMS = (0x2B2B33, 0x3B3A4A, 0x4A3A2A, 0x23324A)
ROLE_ACCESSORY = (
    (("แม่บ้าน", "แม่ครัว", "แม่ค้า", "พนักงานร้าน", "บาริสต้า"), "apron"),
    (("คนขับ", "ช่าง", "ยาม", "รปภ", "ไรเดอร์", "คนส่ง"), "cap"),
    (("เชฟ", "พ่อครัว"), "chef"),
    (("ผู้จัดการ", "หัวหน้า", "เลขา", "บัญชี", "พนักงาน", "ทนาย", "เจ้าของ", "ประธาน"), "tie"),
    (("นักเรียน", "นักศึกษา", "ลูกชาย", "ลูกสาว", "หลาน", "เด็กฝึกงาน"), "bag"),
    (("ป้า", "ยาย", "คุณนาย", "แม่", "เพื่อนบ้าน"), "earrings"),
)
FEMININE = ("ป้า", "ยาย", "นาง", "แม่", "คุณนาย", "สาว", "พี่สาว", "น้องสาว", "ลูกสาว", "เลขา", "แม่บ้าน", "หญิง")


def _h(text: str) -> int:
    return int(hashlib.sha1(text.encode()).hexdigest()[:8], 16)


def suspect_looks(suspects: list[dict]) -> list[dict]:
    """A stable, distinct look per suspect from their name and role (no image model needed)."""
    looks, used_tops = [], set()
    for k, s in enumerate(suspects):
        name, role = s.get("name", ""), s.get("role", "")
        h = _h(name + role)
        acc = next((a for words, a in ROLE_ACCESSORY if any(w in role or w in name for w in words)),
                   ("scarf", "glasses", "none", "bag")[h % 4])
        fem = any(w in role or w in name for w in FEMININE)
        style = ("bun", "long")[h % 2] if fem else ("short", "spiky", "bald", "short")[h % 4]
        top = next(c for c in TOPS[h % len(TOPS):] + TOPS if c not in used_tops)
        used_tops.add(top)
        look = {"skin": SKINS[(h >> 4) % len(SKINS)], "hair": HAIRS[(h >> 8) % len(HAIRS)], "hairStyle": style,
                "top": top, "bottom": BOTTOMS[(h >> 12) % len(BOTTOMS)], "height": 0.93 + ((h >> 16) % 13) / 100,
                "build": 0.9 + ((h >> 20) % 30) / 100, "accent": TOPS[(h >> 24) % len(TOPS)]}
        if acc == "glasses":
            look["glasses"] = 0x222222
        elif acc != "none":
            look["accessory"] = acc
        looks.append(look)
    return looks


COMEDY_NOTES = """
COMEDY TONE (this channel is the blocky, game-world version of the series — viewers come to laugh):
- The case is petty and relatable, never a real crime: a vanished snack, a mystery food order, a stolen parking
  spot, a group-gift signed by one person. Stakes are tiny, everyone overreacts — that is the joke.
- The hook is a funny, oddly specific question ("ใครกินหมูกระทะผมไปสามจาน?"), not a dark one.
- Suspects each have one silly trait the viewer remembers (always on the phone, swears they're on a diet…).
- The twist and the culprit's reason are a punchline: an absurd, harmless motive. The detective's last line is a
  deadpan joke; the owl can react. Keep the clues fair so the viewer can still guess.
- Casual everyday Thai, playful, light teasing only — no rude words, no jokes about looks, weight or groups."""


# Comedy channel: the case type rotates through this wheel, one step per posting slot, so the same kind of
# case (and set) never comes twice in a row and every type comes round before any repeats.
CASE_WHEEL = (
    ("ตู้เย็นออฟฟิศ: ขนม ข้าวกล่อง นมเปรี้ยว ของใครหายไป", "office"),
    ("รูมเมท: แอบใช้ของ แอบกิน เปิดแอร์ทิ้ง ค่าไฟพุ่ง", "apartment"),
    ("คาเฟ่: ชื่อบนแก้วผิด แก้วสลับ ใครแซงคิว", "cafe"),
    ("ของขวัญกลุ่มหรือลงขันในออฟฟิศ ที่มีคนแอบเนียน", "office"),
    ("พัสดุออนไลน์ส่งผิดห้อง หรือมีคนแกะกล่องก่อน", "apartment"),
    ("งานวันเกิด: เค้กโดนแอบกินก่อนเป่าเทียน", "apartment"),
    ("ประชุมออนไลน์: ใครเปิดไมค์ค้าง ใครส่งสติ๊กเกอร์ผิดกลุ่ม", "office"),
    ("สัตว์เลี้ยงในบ้าน: แจกันแตก ขนมหาย — คนหรือแมวทำ", "apartment"),
    ("จับฉลากปีใหม่: ของขวัญถูกสลับ", "office"),
    ("ของหายหน้าห้อง: ร่ม รองเท้า หมวกกันน็อก", "apartment"),
    ("ที่ชาร์จ สายชาร์จ ปากกาดี ๆ หายจากโต๊ะทำงาน", "office"),
    ("ร้านอาหารกับเพื่อน: บิลหรือออร์เดอร์แปลก ๆ (นาน ๆ ครั้ง)", "cafe"),
)


def slot_step(now=None) -> int:
    """Posting-slot counter, +1 per slot. Counts the slot the run belongs to (the latest posting hour that
    has passed), not the clock: GitHub's cron often starts a noon slot at 3 pm or an evening one after midnight."""
    import datetime as dt
    import os
    bkk = dt.timezone(dt.timedelta(hours=7))
    now = now or dt.datetime.now(bkk)
    hours = sorted({int(h) for h in os.environ.get("STORY_SLOT_HOURS", "").split(",") if h.strip().isdigit()}) or [12, 19]
    slots = [(now.replace(hour=h, minute=0, second=0, microsecond=0) - dt.timedelta(days=d), i)
             for i, h in enumerate(hours) for d in (0, 1)]
    slot, i = max((s for s in slots if s[0] <= now), default=(now, 0))
    return (slot.date() - dt.date(2026, 1, 1)).days * len(hours) + i


def case_for_slot(now=None) -> tuple[str, str]:
    """This slot's case type and set, stepping through CASE_WHEEL in order."""
    return CASE_WHEEL[slot_step(now) % len(CASE_WHEEL)]


def write_toon(topic: str, angle: str = "") -> MysteryPlan:
    notes = TOON_NOTES + (COMEDY_NOTES if TOON3D_LOOK == "blocky" else "")
    plan = write_mystery3d(topic, (angle + "\n\n" + notes).strip())
    plan.style = "toon3d"
    return plan


def shots(plan: MysteryPlan) -> list[str]:
    """One camera shot per beat: hook, arrive (first scene), think (later scenes), suspects, clue, pause,
    reveal / reveal2, ending."""
    out, arrived, reveals = [], False, 0
    for i, s in enumerate(plan.scenes):
        v = s.visual
        if i == 0:
            out.append("hook")
        elif v == "scene":
            out.append("think" if arrived else "arrive")
            arrived = True
        elif v == "reveal":
            out.append("reveal" if reveals == 0 else "reveal2")
            reveals += 1
        else:
            out.append(v)
        if v == "suspects":
            arrived = True
    return out


def render_beats(plan: MysteryPlan, beat_durs: list[float], run_dir: Path) -> dict[int, Path]:
    """Render every beat except the pause to run_dir/toon_<i>.mp4. Returns {beat: mp4}."""
    if not (TOON_DIR / "node_modules" / "puppeteer").exists():
        raise RuntimeError(f"toon3d renderer not installed: run `npm ci && npx puppeteer browsers install "
                           f"chrome-headless-shell` in {TOON_DIR}")
    width = int(ENV.get("TOON3D_WIDTH") or os.environ.get("TOON3D_WIDTH") or 720)   # upscaled to 1080 by the overlay pass
    first_clue = next((s.icon for s in plan.scenes if s.visual == "clue"), "ring")
    beats, clips = [], {}
    for i, (sc, shot, d) in enumerate(zip(plan.scenes, shots(plan), beat_durs)):
        out = run_dir / f"toon_{i}.mp4"
        icon = sc.icon if shot == "clue" else first_clue if shot == "hook" else ""
        beats.append({"shot": shot, "frames": max(int(round(d * FPS)), 1), "icon": icon, "focus": sc.focus,
                      "emotion": sc.emotion, "out": "" if shot == "pause" else str(out)})
        if shot != "pause":
            clips[i] = out
    job = {"width": width, "height": width * 16 // 9, "fps": FPS, "set": SET_FOR.get(plan.setting, "apartment"),
           "answer": plan.answer_suspect, "suspects": suspect_looks(plan.suspects), "beats": beats,
           "look": TOON3D_LOOK}   # "blocky" = block figures, daylight
    job_path = run_dir / "toon_job.json"
    job_path.write_text(json.dumps(job, ensure_ascii=False, indent=1))
    t0 = time.time()
    print(f"  [toon3d] rendering {sum(b['frames'] for b in beats if b['out'])} frames at {width}px "
          f"({job['set']}, {len(job['suspects'])} suspects)…")
    subprocess.run(["node", str(TOON_DIR / "render.mjs"), str(job_path)], check=True)
    print(f"  [toon3d] 3D shots done in {time.time() - t0:.0f}s")
    return clips
