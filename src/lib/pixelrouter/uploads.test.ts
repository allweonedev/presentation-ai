import assert from "node:assert/strict";
import test from "node:test";
import { findCompletedUpload } from "./uploads";

test("recovery only accepts completed uploads for the exact request", async () => {
  const id = "request";
  const file = { customId: id, status: "Uploaded", key: "original" };
  const key = await findCompletedUpload(id, async ({ offset }) =>
    offset === 0
      ? {
          files: [
            { ...file, customId: "other", key: "unrelated" },
            { ...file, status: "Uploading" },
          ],
          hasMore: true,
        }
      : { files: offset === 2 ? [file] : [], hasMore: false },
  );
  assert.equal(key, "original");
  for (const status of ["Failed", "Deletion Pending"]) {
    assert.equal(
      await findCompletedUpload(id, async () => ({
        files: [{ ...file, status }],
        hasMore: false,
      })),
      undefined,
    );
  }
  assert.equal(
    await findCompletedUpload(id, async () => ({ files: [], hasMore: false })),
    undefined,
  );
});

test("an in-flight upload or failed lookup cannot trigger a second upload", async () => {
  await assert.rejects(
    findCompletedUpload("request", async () => ({
      files: [{ customId: "request", status: "Uploading", key: "pending" }],
      hasMore: false,
    })),
    /pending/,
  );
  await assert.rejects(
    findCompletedUpload("request", async () => {
      throw Error("offline");
    }),
    /offline/,
  );
});

test("a truncated search is never reported as a missing image", async () => {
  const batch = Array.from({ length: 100 }, () => ({
    customId: null,
    status: "Uploaded",
    key: "unrelated",
  }));
  const lookup = (end: number, found: boolean) =>
    findCompletedUpload("request", async ({ offset }) => ({
      files:
        found && offset === 1000
          ? [{ customId: "request", status: "Uploaded", key: "original" }]
          : batch,
      hasMore: offset + batch.length < end,
    }));
  assert.equal(await lookup(1000, false), undefined);
  assert.equal(await lookup(1100, true), "original");
  // At the scan limit, only the last page's hasMore flag differs.
  assert.equal(await lookup(10_000, false), undefined);
  await assert.rejects(lookup(10_001, false), /incomplete/);
  await assert.rejects(
    findCompletedUpload("request", async () => ({ files: [], hasMore: true })),
    /advance/,
  );
});
