type ListUploads = (options: { limit: number; offset: number }) => Promise<{
  hasMore: boolean;
  files: readonly { customId: string | null; status: string; key: string }[];
}>;

// Only a complete scan can establish absence. If the search runs out of
// time or pages, retain the ticket instead of risking another upload.
export async function findCompletedUpload(id: string, list: ListUploads) {
  let offset = 0;
  let pending = false;
  const deadline = Date.now() + 20_000;
  for (let page = 0; page < 100 && Date.now() < deadline; page++) {
    const { files, hasMore } = await list({ limit: 100, offset });
    for (const file of files) {
      if (file.customId !== id) continue;
      if (file.status === "Uploaded") return file.key;
      if (file.status === "Uploading") pending = true;
    }
    if (!hasMore) {
      if (pending) throw Error("Upload still pending");
      return undefined;
    }
    if (!files.length) throw Error("Upload lookup did not advance");
    offset += files.length;
  }
  throw Error("Upload search incomplete");
}
