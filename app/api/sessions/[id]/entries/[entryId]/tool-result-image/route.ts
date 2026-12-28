import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "@/lib/tool-result-images";
import { readIndexedToolResultImage } from "@/lib/transcript-index";

function decodeBoundedBase64(data: string | null): Buffer | null {
  // Reject malformed and obviously oversized payloads before allocating.
  if (
    !data ||
    data.length > Math.ceil(MAX_TOOL_RESULT_IMAGE_BYTES * 4 / 3) + 4 ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  ) {
    return null;
  }

  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.length > MAX_TOOL_RESULT_IMAGE_BYTES) return null;
  return bytes;
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const blockIndexParam = new URL(req.url).searchParams.get("blockIndex");
  const blockIndex = blockIndexParam === null ? Number.NaN : Number(blockIndexParam);
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) {
    return NextResponse.json({ error: "Valid blockIndex is required" }, { status: 400 });
  }

  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return NextResponse.json({ error: "Session not found" }, { status: 404 });

    const image = readIndexedToolResultImage(filePath, entryId, blockIndex);
    if (!image) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    if (image === "entry-not-found") return NextResponse.json({ error: "Tool result not found" }, { status: 404 });
    if (image === "image-not-found") return NextResponse.json({ error: "Tool result image not found" }, { status: 404 });
    if (!TOOL_RESULT_IMAGE_MIMES.has(image.mime)) {
      return NextResponse.json({ error: "Unsupported image type" }, { status: 415 });
    }

    const bytes = decodeBoundedBase64(image.data);
    if (!bytes) return NextResponse.json({ error: "Invalid or oversized image data" }, { status: 413 });

    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new Response(body, {
      headers: {
        "Content-Type": image.mime,
        "Content-Length": String(bytes.byteLength),
        // A session's entry id and block index name these bytes for good: pi
        // only appends, a migration's rewrite keeps every entry, and a context
        // edit leaves raw history alone. Revalidating re-sent multi-MB images
        // and decoded their base64 again on each view.
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
