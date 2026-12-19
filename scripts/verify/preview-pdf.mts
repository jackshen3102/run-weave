/** Disposable HTTP integration verifier for authenticated PDF preview streaming and safety guards. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  open,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRequireAuth } from "../../backend/src/auth/middleware";
import { AuthService } from "../../backend/src/auth/service";
import { registerTerminalPreviewRoutes } from "../../backend/src/routes/terminal/preview/index";
import type { TerminalSessionManager } from "../../backend/src/terminal/manager/manager";
import { PDF_PREVIEW_MAX_BYTES } from "../../backend/src/terminal/preview/pdf";

const execFileAsync = promisify(execFile);

const require = createRequire(
  new URL("../../backend/package.json", import.meta.url),
);
const express = require("express") as typeof import("express");

function buildSamplePdfBuffer(title: string): Buffer {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
  ];
  const streamBody = `BT /F1 14 Tf 24 96 Td (${title}) Tj ET`;
  objects.push(
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamBody, "ascii")} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
  );
  objects.push(
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  );

  let output = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(output, "ascii"));
    output += obj;
  }
  const xrefOffset = Buffer.byteLength(output, "ascii");
  output += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    output += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(output, "ascii");
}

const root = await mkdtemp(path.join(tmpdir(), "runweave-pdf-"));
const outsideRoot = await mkdtemp(path.join(tmpdir(), "runweave-pdf-outside-"));
const validBytes = buildSamplePdfBuffer("Runweave PDF Verification");
const validRelativeName = "验收 sample.PDF";
const validFile = path.join(root, validRelativeName);
const outsideFile = path.join(outsideRoot, "outside.pdf");
await writeFile(validFile, validBytes);
await writeFile(outsideFile, validBytes);

const password = randomUUID();
const auth = new AuthService({
  username: "fixture",
  password,
  jwtSecret: randomUUID(),
  accessTokenTtlMs: 600_000,
  refreshTokenTtlMs: 600_000,
  refreshCookieName: "fixture",
  secureCookies: false,
});
const login = (await auth.login("fixture", password))!;
let projectPath: string | null = root;
const manager = {
  getProject: (id: string) =>
    id === "fixture" ? { id, path: projectPath, mainBranch: "main" } : undefined,
  getProjectContext: () => undefined,
  resolveParentProjectId: (id: string) => id,
} as unknown as TerminalSessionManager;

const app = express();
app.use(express.json());
const router = express.Router();
registerTerminalPreviewRoutes(router, manager);
app.use("/api/terminal", createRequireAuth(auth), router);

const server = http.createServer(app);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const endpoint = `${base}/api/terminal/project/fixture/preview/pdf`;

const requestPdf = (
  requestedPath: string,
  options?: { token?: string | null; method?: string },
) => {
  const token =
    options && "token" in options ? options.token : login.accessToken;
  const query = new URLSearchParams({ path: requestedPath });
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return fetch(`${endpoint}?${query.toString()}`, {
    method: options?.method ?? "GET",
    headers,
  });
};

const report: string[] = [];

try {
  // 1. Valid PDF streaming & headers (GET and HEAD)
  const okRes = await requestPdf(validRelativeName);
  assert.equal(okRes.status, 200);
  assert.match(okRes.headers.get("content-type") ?? "", /^application\/pdf\b/i);
  assert.equal(okRes.headers.get("content-disposition"), "inline");
  assert.equal(okRes.headers.get("cache-control"), "no-store");
  assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(okRes.headers.get("content-length"), String(validBytes.length));
  assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), validBytes);

  const headRes = await requestPdf(validRelativeName, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), String(validBytes.length));
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);
  report.push("PDF-HTTP: 200 byte-exact GET, HEAD, inline, no-store and nosniff verified");

  // 2. Authentication checks
  assert.equal((await requestPdf(validRelativeName, { token: null })).status, 401);
  assert.equal((await requestPdf(validRelativeName, { token: "invalid" })).status, 401);
  report.push("PDF-AUTH: unauthenticated and invalid bearer tokens rejected with 401");

  // 3. Path containment, symlink escape, missing file, method & directory checks
  assert.equal((await requestPdf("../escape.pdf")).status, 403);
  const escapeSymlink = path.join(root, "escape-link.pdf");
  await symlink(outsideFile, escapeSymlink);
  assert.equal((await requestPdf("escape-link.pdf")).status, 403);
  assert.equal((await requestPdf("missing.pdf")).status, 404);

  const postRes = await requestPdf(validRelativeName, { method: "POST" });
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");

  await mkdir(path.join(root, "directory.pdf"));
  assert.equal((await requestPdf("directory.pdf")).status, 400);
  assert.equal(
    (
      await fetch(endpoint, {
        headers: { Authorization: `Bearer ${login.accessToken}` },
      })
    ).status,
    400,
  );
  report.push("PDF-BOUNDARY: ../escape.pdf, escaping symlink (403), missing (404), non-GET/HEAD (405) and directory (400) rejected");

  // 4. Magic bytes, extension, empty file (415) and > 50 MiB limit (413)
  await writeFile(path.join(root, "plain.txt"), validBytes);
  assert.equal((await requestPdf("plain.txt")).status, 415);

  await writeFile(path.join(root, "fake.pdf"), "not a pdf document");
  assert.equal((await requestPdf("fake.pdf")).status, 415);

  await writeFile(path.join(root, "empty.pdf"), "");
  assert.equal((await requestPdf("empty.pdf")).status, 415);

  const oversizedPath = path.join(root, "oversized.pdf");
  const oversizedHandle = await open(oversizedPath, "w");
  try {
    await oversizedHandle.write(validBytes);
    await oversizedHandle.truncate(PDF_PREVIEW_MAX_BYTES + 1);
  } finally {
    await oversizedHandle.close();
  }
  assert.equal((await requestPdf("oversized.pdf")).status, 413);
  report.push("PDF-VALIDATION: non-pdf extension, fake magic, empty file (415) and >50MiB sparse PDF (413) rejected");

  // 5. Git Changes PDF version preview (working, staged snapshot isolation, deleted, branch, commit, 409/413/415)
  const gitRepo = await mkdtemp(path.join(tmpdir(), "runweave-pdf-git-"));
  try {
    const runGit = async (args: string[]) =>
      (
        await execFileAsync("git", args, {
          cwd: gitRepo,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Verifier",
            GIT_AUTHOR_EMAIL: "verifier@example.com",
            GIT_COMMITTER_NAME: "Verifier",
            GIT_COMMITTER_EMAIL: "verifier@example.com",
          },
        })
      ).stdout.trim();

    await runGit(["init", "-b", "main"]);
    await runGit(["remote", "add", "origin", "https://example.com/repo.git"]);
    const baseBytes = buildSamplePdfBuffer("Base Commit PDF v1");
    const stagedBytes = buildSamplePdfBuffer("Staged Snapshot PDF v2");
    const workingBytes = buildSamplePdfBuffer("Working Tree PDF v3");
    const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

    await writeFile(path.join(gitRepo, "report.pdf"), baseBytes);
    await writeFile(path.join(gitRepo, "deleted.pdf"), baseBytes);
    await writeFile(path.join(gitRepo, "notes.txt"), "hello text\n");
    await runGit(["add", "."]);
    await runGit(["commit", "-m", "initial pdf baseline"]);
    const baseOid = await runGit(["rev-parse", "HEAD"]);
    await runGit(["update-ref", "refs/remotes/origin/main", baseOid]);
    await runGit(["checkout", "-b", "feat/pdf-changes"]);

    await writeFile(path.join(gitRepo, "report.pdf"), stagedBytes);
    await unlink(path.join(gitRepo, "deleted.pdf"));
    await runGit(["add", "report.pdf", "deleted.pdf"]);
    await runGit(["commit", "-m", "commit v2 and delete pdf"]);
    const commitOid = await runGit(["rev-parse", "HEAD"]);

    // Stage v2->v2? Let's test staged vs working divergence on report.pdf:
    const indexBytes = buildSamplePdfBuffer("Index Staged PDF v2.5");
    await writeFile(path.join(gitRepo, "report.pdf"), indexBytes);
    await runGit(["add", "report.pdf"]);
    await writeFile(path.join(gitRepo, "report.pdf"), workingBytes);
    await writeFile(path.join(gitRepo, "notes.txt"), "updated text\n");
    await writeFile(path.join(gitRepo, "fake-change.pdf"), "not a pdf");

    projectPath = gitRepo;
    const authHeaders = { Authorization: `Bearer ${login.accessToken}` };
    const fetchDiff = async (params: Record<string, string>) => {
      const res = await fetch(
        `${base}/api/terminal/project/fixture/preview/file-diff?${new URLSearchParams(params).toString()}`,
        { headers: authHeaders },
      );
      assert.equal(res.status, 200);
      return (await res.json()) as {
        contentKind: string;
        status: string;
        oldSide?: { state: string; version?: string; contentKind?: string };
        newSide?: { state: string; version?: string; contentKind?: string; mimeType?: string };
      };
    };
    const fetchChangePdf = (params: Record<string, string>, method = "GET") =>
      fetch(
        `${base}/api/terminal/project/fixture/preview/change-pdf?${new URLSearchParams(params).toString()}`,
        { method, headers: authHeaders },
      );

    // Working vs Staged snapshot isolation on the same path
    const workingDiff = await fetchDiff({ path: "report.pdf", kind: "working" });
    assert.equal(workingDiff.contentKind, "pdf");
    assert.equal(workingDiff.newSide?.state, "ready");
    assert.equal(workingDiff.newSide?.mimeType, "application/pdf");
    assert.equal(workingDiff.newSide?.version, sha256(workingBytes));

    const stagedDiff = await fetchDiff({ path: "report.pdf", kind: "staged" });
    assert.equal(stagedDiff.contentKind, "pdf");
    assert.equal(stagedDiff.newSide?.state, "ready");
    assert.equal(stagedDiff.newSide?.version, sha256(indexBytes));

    const workingPdfRes = await fetchChangePdf({
      path: "report.pdf",
      kind: "working",
      side: "new",
      version: workingDiff.newSide!.version!,
    });
    assert.equal(workingPdfRes.status, 200);
    assert.equal(workingPdfRes.headers.get("cache-control"), "no-store");
    assert.equal(workingPdfRes.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await workingPdfRes.arrayBuffer()), workingBytes);

    const stagedPdfRes = await fetchChangePdf({
      path: "report.pdf",
      kind: "staged",
      side: "new",
      version: stagedDiff.newSide!.version!,
    });
    assert.equal(stagedPdfRes.status, 200);
    assert.deepEqual(Buffer.from(await stagedPdfRes.arrayBuffer()), indexBytes);

    const headChangeRes = await fetchChangePdf(
      {
        path: "report.pdf",
        kind: "staged",
        side: "new",
        version: stagedDiff.newSide!.version!,
      },
      "HEAD",
    );
    assert.equal(headChangeRes.status, 200);
    assert.equal(headChangeRes.headers.get("content-length"), String(indexBytes.length));
    assert.equal((await headChangeRes.arrayBuffer()).byteLength, 0);

    // Commit & Branch scopes (including deleted PDF oldSide recovery)
    const commitDeletedDiff = await fetchDiff({
      path: "deleted.pdf",
      kind: "commit",
      commitOid,
    });
    assert.equal(commitDeletedDiff.status, "deleted");
    assert.equal(commitDeletedDiff.contentKind, "pdf");
    assert.equal(commitDeletedDiff.oldSide?.state, "ready");
    assert.equal(commitDeletedDiff.oldSide?.version, sha256(baseBytes));

    const deletedPdfRes = await fetchChangePdf({
      path: "deleted.pdf",
      kind: "commit",
      commitOid,
      side: "old",
      version: commitDeletedDiff.oldSide!.version!,
    });
    assert.equal(deletedPdfRes.status, 200);
    assert.deepEqual(Buffer.from(await deletedPdfRes.arrayBuffer()), baseBytes);

    const branchDiff = await fetchDiff({
      path: "report.pdf",
      kind: "branch",
      baseOid,
    });
    assert.equal(branchDiff.contentKind, "pdf");
    assert.equal(branchDiff.newSide?.version, sha256(workingBytes));
    const branchPdfRes = await fetchChangePdf({
      path: "report.pdf",
      kind: "branch",
      baseOid,
      side: "new",
      version: branchDiff.newSide!.version!,
    });
    assert.equal(branchPdfRes.status, 200);
    assert.deepEqual(Buffer.from(await branchPdfRes.arrayBuffer()), workingBytes);

    // Stale version (409), fake PDF unsupported, text change (415) & oversized >50MiB (413)
    assert.equal(
      (
        await fetchChangePdf({
          path: "report.pdf",
          kind: "working",
          side: "new",
          version: "0".repeat(64),
        })
      ).status,
      409,
    );

    const fakeDiff = await fetchDiff({ path: "fake-change.pdf", kind: "working" });
    assert.equal(fakeDiff.contentKind, "binary");
    assert.equal(fakeDiff.newSide?.state, "unsupported");

    const textDiff = await fetchDiff({ path: "notes.txt", kind: "working" });
    assert.equal(
      (
        await fetchChangePdf({
          path: "notes.txt",
          kind: "working",
          side: "new",
          version: textDiff.newSide!.version!,
        })
      ).status,
      415,
    );

    const oversizedChange = path.join(gitRepo, "huge-change.pdf");
    const hugeHandle = await open(oversizedChange, "w");
    try {
      await hugeHandle.write(validBytes);
      await hugeHandle.truncate(PDF_PREVIEW_MAX_BYTES + 1);
    } finally {
      await hugeHandle.close();
    }
    const hugeDiff = await fetchDiff({ path: "huge-change.pdf", kind: "working" });
    assert.equal(hugeDiff.contentKind, "pdf");
    assert.equal(hugeDiff.newSide?.state, "too-large");
    assert.equal(
      (
        await fetchChangePdf({
          path: "huge-change.pdf",
          kind: "working",
          side: "new",
          version: "0".repeat(64),
        })
      ).status,
      413,
    );
    report.push("PDF-GIT-CHANGES: working/staged/branch/commit/deleted streaming and 409/413/415/unsupported guards verified");
  } finally {
    await rm(gitRepo, { recursive: true, force: true });
  }

  // 6. Null projectPath: explicit absolute path allowed read-only (200), relative path rejected (409)
  projectPath = null;
  const absRes = await requestPdf(outsideFile);
  assert.equal(absRes.status, 200);
  assert.deepEqual(Buffer.from(await absRes.arrayBuffer()), validBytes);
  assert.equal((await requestPdf("relative.pdf")).status, 409);
  report.push("PDF-PROJECTLESS: explicit absolute path allowed (200) and relative path rejected (409) when projectPath is null");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
  await rm(outsideRoot, { recursive: true, force: true });
}

await assert.rejects(() => access(root));
await assert.rejects(() => access(outsideRoot));
report.push("PDF-CLEANUP: temporary directories removed");
console.log(JSON.stringify({ ok: true, report }, null, 2));
