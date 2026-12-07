// Make the push-notification thumbnail (Push Notification Engine,
// Phase B, 2026-12-07; D1).
//
// Centre-crops the topic scene asset to 1024x512 (2:1) and encodes it
// as JPEG. The thumbnail is what the push notification carries — NOT
// the full poster (the full portrait/square poster stays for the
// homepage and share). The scene asset is the same one the poster
// render uses (public/assets/card-backgrounds/bg-<sceneId>.jpg), so
// the thumbnail and the poster show the same scene.
//
// Size budget: 200 KB. Quality starts at 80 and steps down to 70,
// then 60; if the file is still over budget the script FAILS (exit 1)
// and the workflow proceeds WITHOUT a thumbnail (Text Only) — a
// missing thumbnail never blocks the publish.
//
// Usage:
//   node scripts/daily-content/poster/make-thumbnail.mjs \
//     --scene <sceneId> --out poster-out/thumbnail.jpg
//   node scripts/daily-content/poster/make-thumbnail.mjs \
//     --asset public/assets/card-backgrounds/bg-food-sharing.jpg \
//     --out poster-out/thumbnail.jpg
//
// Output: a JSON summary on stdout:
//   {"scene":"food-sharing","out":"poster-out/thumbnail.jpg",
//    "bytes":123456,"quality":80,"width":1024,"height":512}
// Run: node scripts/daily-content/poster/make-thumbnail.mjs (from the
// worktree root).
import { access, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "../../..");

export const THUMBNAIL_WIDTH = 1024;
export const THUMBNAIL_HEIGHT = 512;
export const THUMBNAIL_MAX_BYTES = 200 * 1024; // 200 KB
const QUALITIES = [80, 70, 60];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--scene" && argv[i + 1]) args.scene = argv[++i];
    else if (argv[i] === "--asset" && argv[i + 1]) args.asset = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

function fail(message) {
  console.error(`make-thumbnail: ${message}`);
  process.exit(1);
}

export async function makeThumbnail({ scene, asset, out }) {
  if (!out) throw new Error("--out <path> is required");
  let assetPath;
  if (asset) {
    assetPath = path.isAbsolute(asset) ? asset : path.resolve(root, asset);
  } else if (scene) {
    if (!/^[a-z0-9-]+$/.test(scene)) throw new Error(`invalid scene id ${JSON.stringify(scene)}`);
    assetPath = path.join(root, "public", "assets", "card-backgrounds", `bg-${scene}.jpg`);
  } else {
    throw new Error("one of --scene <sceneId> or --asset <path> is required");
  }
  try {
    await access(assetPath);
  } catch {
    throw new Error(`scene asset not found: ${assetPath}`);
  }
  const image = sharp(assetPath);
  const meta = await image.metadata();
  if (!meta.width || !meta.height) throw new Error(`cannot read dimensions of ${assetPath}`);
  let last;
  for (const quality of QUALITIES) {
    const buf = await sharp(assetPath)
      .resize(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, { fit: "cover", position: "centre" })
      .jpeg({ quality })
      .toBuffer();
    last = { buf, quality };
    if (buf.length <= THUMBNAIL_MAX_BYTES) break;
  }
  if (last.buf.length > THUMBNAIL_MAX_BYTES) {
    throw new Error(
      `thumbnail still ${last.buf.length} bytes at quality ${last.quality} (budget ${THUMBNAIL_MAX_BYTES}) — refusing to ship an oversized thumbnail`,
    );
  }
  const outPath = path.isAbsolute(out) ? out : path.resolve(root, out);
  await writeFile(outPath, last.buf);
  const { size } = await stat(outPath);
  return {
    scene: scene ?? path.basename(assetPath),
    out: outPath,
    bytes: size,
    quality: last.quality,
    width: THUMBNAIL_WIDTH,
    height: THUMBNAIL_HEIGHT,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  makeThumbnail(args)
    .then((summary) => console.log(JSON.stringify(summary)))
    .catch((e) => fail(e instanceof Error ? e.message : String(e)));
}
