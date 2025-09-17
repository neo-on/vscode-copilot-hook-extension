import * as vscode from "vscode";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const PORT = 38120;
const BASE_DIR = "C:\\copilot-hook-temp"; // requested fixed folder

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function repoNameFromContext(ctx: string, defaultName = "repo") {
  // try to find a line like ==== FILE: path ==== and infer repo name
  // fallback: use defaultName
  // For simplicity, extension will try to read a repo name header if present.
  return defaultName;
}

export function activate(context: vscode.ExtensionContext) {
  console.log("🔧 [EXT] Copilot-hook extension activating...");

  ensureDir(BASE_DIR);

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/analyze") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "error", message: "Not found" }));
        return;
      }

      // collect body
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        console.log("📡 [EXT] Received context payload. Size:", body.length);

        // Try to infer repo folder name. The hook writes files under BASE_DIR/<repoName>
        // The hook also posted raw context text (which does not include repo name).
        // We'll attempt to find a repo name pattern in headers or header 'x-repo-name'
        // but the hook doesn't send one currently — so we will try to find a best-effort repo name
        // by checking the directory that most recently changed in BASE_DIR; fallback to 'default-repo'.
        let repoFolder = "default-repo";
        try {
          const entries = fs.readdirSync(BASE_DIR, { withFileTypes: true });
          // choose the directory with the latest mtime
          let latestMtime = 0;
          for (const e of entries) {
            if (e.isDirectory()) {
              const p = path.join(BASE_DIR, e.name);
              const stat = fs.statSync(p);
              const mtime = stat.mtimeMs;
              if (mtime > latestMtime) {
                latestMtime = mtime;
                repoFolder = e.name;
              }
            }
          }
        } catch (err) {
          console.warn(
            "⚠️ [EXT] Could not inspect base dir for repo folders:",
            err
          );
        }

        const repoDir = path.join(BASE_DIR, repoFolder);
        ensureDir(repoDir);

        // Open Copilot Chat with the context (preferred)
        let opened = false;
        try {
          await vscode.commands.executeCommand("workbench.action.chat.open", {
            query: `You are a senior software architect and compatibility reviewer. Analyze the STAGED CHANGES supplied after the CONTEXT marker and determine whether these changes introduce any BREAKING CHANGE that would affect external consumers, downstream dependencies, or runtime behavior.

Definitions:
- "Breaking change" = any modification likely to cause downstream code, services, or users that depend on this repository to fail, behave incorrectly, or require changes. Examples: renamed/removed public functions, changed function signatures, changed output formats, changed network endpoints, removed CLI flags, renamed config keys, changed DB schema or serialized formats, changed default behavior breaking backward compatibility.
- "External consumer" = libraries, services, other repositories, mobile/web clients, CLI users, third-party integrations, or users of published artifacts.

Tasks (in order):
1. Deeply analyze the staged diffs and staged file contents provided in CONTEXT.
2. Decide if these changes introduce any breaking changes (Yes/No).
3. If YES, for each breaking change produce:
   - id: short unique id (e.g., "BC-001")
   - title: one-line title
   - files: list of file paths involved
   - hunks: start_line, end_line, and a small diff_excerpt (≤5 lines)
   - why_breaking: precise explanation tied to code lines or examples
   - severity: Critical | High | Medium | Low
   - impact_scope: who/what is affected
   - suggested_fixes: array of { type: minimal|recommended|migration-script|compatibility-strategy, description, patch (diff or snippet or null) }
   - notes: optional extra notes
4. If NO, provide a short explanation why safe and any unlikely risks to watch for.
5. For every claim, include precise evidence: quote diff lines (≤5 lines) and point to file paths and hunk lines.
6. Provide an overall confidence score (0-100) and list assumptions used (e.g., "assume src/api is public API").

OUTPUT (strict JSON only):
Return a single JSON object exactly matching this schema (do not return extra top-level keys):

{
  "breaking_changes": boolean,
  "summary": string,
  "confidence": number,
  "assumptions": [string],
  "details": [
    {
      "id": string,
      "title": string,
      "files": [string],
      "hunks": [{"start_line": number, "end_line": number, "diff_excerpt": string}],
      "why_breaking": string,
      "severity": "Critical"|"High"|"Medium"|"Low",
      "impact_scope": string,
      "suggested_fixes": [{"type":"minimal"|"recommended"|"migration-script"|"compatibility-strategy", "description": string, "patch": string | null}],
      "notes": string
    }
  ],
  "recommendations": [string]
}

ADDITIONAL GUIDELINES:
- Be conservative: if uncertain, flag a possible breaking change and explain how to verify (tests, integration).
- Avoid echoing secrets; if secrets are present, mark "contains potential secrets" and do not include full secret values.
- If schema or serialized format changed, include migration steps and backward-compatible options.
- Keep code excerpts no longer than 5 lines each.
- Prefer clear, actionable fixes.

==== CONTEXT ====
${body}`,
          });

          opened = true;
          vscode.window.showInformationMessage(
            "✅ Copilot Chat opened with commit context."
          );
        } catch (err) {
          console.warn(
            "⚠️ [EXT] workbench.action.chat.open failed, falling back to editor. Error:",
            err
          );
        }

        if (!opened) {
          // fallback: open an untitled doc
          try {
            const doc = await vscode.workspace.openTextDocument({
              content: body,
              language: "markdown",
            });
            await vscode.window.showTextDocument(doc, { preview: false });
            vscode.window.showInformationMessage(
              "✅ Context opened in editor (fallback)."
            );
          } catch (err) {
            console.error("❌ [EXT] Could not open editor fallback:", err);
          }
        }

        // Write a response file so the hook can read it (and for auditing)
        const responsePath = path.join(repoDir, "copilot_response.txt");
        const responseText = [
          `✅ Copilot Chat opened by extension at ${new Date().toISOString()}.`,
          "Please review Copilot Chat inside VS Code and paste any additional feedback here if needed.",
          "",
          'You can add an explicit "proceed: false" line here if you want the hook to abort the commit.',
        ].join("\n");

        try {
          fs.writeFileSync(responsePath, responseText, { encoding: "utf8" });
          console.log("✅ [EXT] Wrote response file to", responsePath);
        } catch (err) {
          console.error("❌ [EXT] Failed to write response file:", err);
        }

        // Return a JSON response
        const jsonResp = {
          status: "ok",
          proceed: true,
          message: "Context opened in Copilot Chat (or editor).",
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(jsonResp));
      });
    } catch (err: any) {
      console.error("❌ [EXT] Error handling request:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", message: String(err) }));
    }
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(
      `🚀 [EXT] Copilot-hook server listening on http://127.0.0.1:${PORT}`
    );
    vscode.window.showInformationMessage(
      `Copilot-hook server running on port ${PORT}`
    );
  });

  context.subscriptions.push({ dispose: () => server.close() });
  console.log("✅ [EXT] Activated copilot-hook extension.");
}

export function deactivate() {
  console.log("🛑 [EXT] Extension deactivated.");
}
