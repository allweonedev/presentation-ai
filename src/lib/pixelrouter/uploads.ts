type ListUploads = (options: { limit: number; offset: number }) => Promise<{
  hasMore: boolean;
  files: readonly { customId: string | null; status: string; key: string }[];
}>;

// Best-effort reconciliation on recovery only. Bound work on large accounts.
// A miss still reuses the original generation ID and cannot buy a second job.
export async function findCompletedUpload(id: string, list: ListUploads) {
  let offset = 0;
  let pending = false;
  for (let page = 0; page < 10; page++) {
    const { files, hasMore } = await list({ limit: 100, offset });
    for (const file of files) {
      if (file.customId !== id) continue;
      if (file.status === "Uploaded") return file.key;
      if (file.status === "Uploading") pending = true;
    }
    if (!hasMore) break;
    if (!files.length) throw Error("Upload lookup did not advance");
    offset += files.length;
  }
  if (pending) throw Error("Upload still pending");
}
