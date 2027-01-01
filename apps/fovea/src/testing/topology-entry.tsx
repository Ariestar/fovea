import { mount, signal, View } from "nsh";
import { initialPrefs } from "../persistence";
import { FoveaStore } from "../store";
import { transcriptBranches } from "../ui/conversation/rows";
import { RowCell } from "../ui/conversation/RowCell";

function App() {
  const store = new FoveaStore({ prefs: initialPrefs(), persist: () => {},
    connect: () => { throw new Error("Offline topology fixture"); } });
  store.homeId.set("home");
  store.conversationId.set("root");
  const branch = (id: string, title: string, parentId: string | null) => ({
    id, title, parentId, contextMessageIds: parentId ? ["start"] : [], createdAt: null,
  });
  store.conversations.set([
    branch("root", "Project", null), branch("audit", "Review migration", "root"),
    branch("schema", "Check schema", "audit"), branch("tests", "Run integration tests", "schema"),
    branch("history", "Review history", "audit"), branch("docs", "Update documentation", "root"),
  ]);
  store.messages.set({ "home:root": [
    { id: "start", role: "user", text: "Review release readiness" },
    { id: "reply", role: "assistant", text: "The migration is ready for review." },
  ] });
  store.merges.set({ "home:root": [{ id: "final", sourceId: "audit", targetId: "root",
    summary: "Migration reviewed", messageIds: [], createdAt: "2026-12-01T00:00:00Z" }] });
  store.persistedRuns.set({ "home:audit": [{ id: "audit-run", conversationId: "audit", agentId: "audit-agent",
    userMessageId: "request", assistantMessageId: "response", status: "completed", model: null,
    permissionMode: "ask", createdAt: null, updatedAt: null, error: null, text: "Schema verified.",
    plan: [{ content: "Check constraints", status: "completed" }],
    tools: [{ callId: "check", title: "Validate schema", status: "completed", details: "All checks passed" }],
  }] });
  store.runHistory.set({ "home:audit": { before: null, hasMore: false, loading: false } });
  store.runs.set({ build: { id: "build", conversationId: "tests", homeId: "home", agentId: "builder",
    agentName: "Test runner", userText: "Run tests", text: "", thoughts: "", status: "streaming", startedAt: 1,
    permissions: [], plan: null, tools: [{ callId: "integration", title: "Integration suite", status: "running" }],
  } });
  store.runDiffReady.set({ "audit-run": true });
  store.runDiffs.set({ "audit-run": "--- a/check.ts\n+++ b/check.ts\n@@ -1 +1 @@\n-old\n+new\n" });
  const { rows, toggleBranch, toggleForks } = transcriptBranches(store);
  const tools = signal<Record<string, boolean>>({});
  return (
    <View class="flex-1 bg-background p-4">
      <Each of={Array.from({ length: rows().length }, (_, i) => rows().at(i))} key={(row) => row.key}>
        {(row) => <RowCell row={row} store={store} armedMessageId={() => null} spotDim={() => false}
          onToggleForks={toggleForks} onToggleBranch={toggleBranch} expandedTools={tools} onToggleTool={(id) => tools.update((all) => ({ ...all, [id]: !all[id] }))} onMessageContextMenu={() => {}}
          onOpenMessageMenu={() => {}} />}
      </Each>
    </View>
  );
}

mount(App);
