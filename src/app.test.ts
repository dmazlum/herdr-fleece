import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

// Exercise the actual mod against a small host double. No Herdr session, child
// process, clipboard or user's transcripts are touched by these tests.
function host(mod = "fleece", props: Record<string, unknown> = {}) {
  const state = {
    checking: true,
    visible: true,
    agents: [{ address: "t1", tab: "tab1", space: "space1", status: "idle", since: 1000 }],
    reply: { ok: true, answers: [1, 2], turn: { index: 2, text: "A **bold** answer", prompt: "Hello" }, items: [] },
  };
  const jobs: Array<(cx: any) => Promise<void>> = [];
  const timers: Array<{ ms: number; callback: (cx: any) => void }> = [];
  const executions: string[][] = [];
  const commands: Array<{ name: string; args: any }> = [];
  const closed: unknown[] = [];
  const nodes: Array<{ calls: Record<string, any[]> }> = [];
  let focuses = 0, redraws = 0;
  function element() {
    const node = { calls: {} as Record<string, any[]> };
    nodes.push(node);
    const proxy: any = new Proxy(node, {
      get(_target, name: string) {
        if (name === "when") return (condition: boolean, apply: (el: any) => any) => condition ? apply(proxy) : proxy;
        return (...args: any[]) => { node.calls[name] = args; return proxy; };
      },
    });
    return proxy;
  }
  const cx = {
    focus_handle: () => ({ focus: () => { focuses++; } }),
    notify: () => { redraws++; },
    spawn: (job: (cx: any) => Promise<void>) => jobs.push(job),
    timer: {
      after: (ms: number, callback: (cx: any) => void) => timers.push({ ms, callback }),
      every: (ms: number, callback: (cx: any) => void) => timers.push({ ms, callback }),
    },
  };
  const modules: Record<string, unknown> = {
    "gpui-kit": { View: class {}, div: element },
    "gpui-base": { v_flex: element, h_flex: element, TextView: { markdown: (...args: any[]) => {
      const el = element(); el.markdown(...args); return el;
    } } },
    herdr: {
      agents: () => state.agents,
      focused: () => ({ terminal: "t1", tab: "tab1" }),
      panes: () => [{ pane: "p1", terminal: "t1", tab: "tab1" }],
      props: () => props,
      checking: () => state.checking,
      window: () => ({ visible: state.visible }),
      appHome: () => "/fleece-test",
      theme: () => ({ accent: "#abcdef" }),
      settings: () => ({}),
      notify: () => {},
      openOverlay: () => {},
      closeOverlay: (id: unknown) => closed.push(id),
      run: (name: string, args: unknown) => commands.push({ name, args: structuredClone(args) }),
      exec: async (_program: string, args: string[]) => {
        executions.push(Array.from(args).slice(1));
        return { code: 0, stdout: JSON.stringify(state.reply), stderr: "" };
      },
      nextCommand: () => new Promise(() => {}),
    },
  };
  const source = readFileSync(new URL(`../app/mods/${mod}/main.js`, import.meta.url), "utf8");
  const module: { exports: any } = { exports: {} };
  runInNewContext(transformSync(source, { format: "cjs", target: "node20" }).code, {
    module, exports: module.exports, require: (id: string) => {
      assert.ok(id in modules, `unexpected host module: ${id}`);
      return modules[id];
    },
  });
  const view = new module.exports.default();
  view.init(props, cx);
  async function flush() {
    while (jobs.length) await jobs.shift()!(cx);
  }
  return { view, state, cx, jobs, timers, executions, commands, closed, nodes, flush,
    focuses: () => focuses, redraws: () => redraws };
}

test("app dock reloads a short turn even when its final status is unchanged", async () => {
  const h = host();
  h.view.home = "tab1";
  h.view.tick(h.cx);
  await h.flush();
  h.state.agents[0]!.since = 2000;
  h.view.tick(h.cx);
  await h.flush();
  assert.equal(h.executions.length, 2);
  h.view.tick(h.cx);
  await h.flush();
  assert.equal(h.executions.length, 2, "unchanged state does not launch another engine");
});

test("app dock catches up after a hidden window without dropping its pinned answer", async () => {
  const h = host();
  h.view.address = "t1";
  h.view.pin = 1;
  h.state.visible = false;
  h.view.tick(h.cx);
  await h.flush();
  assert.equal(h.executions.length, 0);
  h.state.agents[0]!.since = 2000;
  h.state.visible = true;
  h.view.tick(h.cx);
  await h.flush();
  assert.deepEqual(h.executions[0], ["state", "--terminal", "t1", "--pin", "1", "--journal"]);
});

test("app dock holds its last list while working and tolerates a missing status time", async () => {
  const h = host();
  h.view.data = h.state.reply;
  h.view.address = "t1";
  h.state.agents[0]!.status = "working";
  h.view.tick(h.cx);
  await h.flush();
  assert.equal(h.executions.length, 0);
  h.state.agents[0]!.status = "idle";
  (h.state.agents[0] as any).since = null;
  h.view.tick(h.cx);
  await h.flush();
  assert.equal(h.executions.length, 1);
});

test("app focus commands give the dock's handle the keyboard", () => {
  const h = host();
  h.view.command("focus", h.cx);
  assert.equal(h.focuses(), 1);
  assert.equal(h.jobs.length, 0);
});

test("checking either app mod does not start helpers, timers or pane mutations", async () => {
  for (const mod of ["fleece", "fleece-dock"]) {
    const h = host(mod, { terminal: "t1", overlay: "overlay1" });
    h.view.render(h.cx);
    await h.flush();
    assert.equal(h.jobs.length, 0, mod);
    assert.equal(h.timers.length, 0, mod);
    assert.equal(h.executions.length, 0, mod);
    assert.equal(h.commands.length, 0, mod);
    assert.equal(h.closed.length, 0, mod);
    assert.equal(h.focuses(), 0, mod);
  }
});

test("app frame preserves selected Markdown and falls back to visible text", () => {
  const h = host();
  h.view.data = h.state.reply;
  const turn = h.state.reply.turn;
  h.view.select({ text: "bold", range: { start: 2, end: 10 } }, turn, h.cx);
  assert.equal(h.view.selection, "**bold**");
  h.view.select({ text: "visible text" }, turn, h.cx);
  assert.equal(h.view.selection, "visible text");
  h.view.select({ text: "fallback", range: { start: -1, end: 900 } }, turn, h.cx);
  assert.equal(h.view.selection, "fallback");
  h.view.select(null, turn, h.cx);
  assert.equal(h.view.selection, null);
});

test("app frame ignores selections from a replaced answer and clears them on paging", () => {
  const h = host();
  h.view.data = h.state.reply;
  h.view.selection = "current";
  h.view.select({ text: "stale" }, { ...h.state.reply.turn }, h.cx);
  assert.equal(h.view.selection, "current");
  h.view.load = () => {};
  h.view.step(-1, h.cx);
  assert.equal(h.view.selection, null);
  assert.equal(h.view.pin, 1);
});

test("app frame clears a selection when a reload replaces the answer", async () => {
  const h = host();
  h.view.address = "t1";
  h.view.data = { ...h.state.reply, turn: { ...h.state.reply.turn, text: "old answer" } };
  h.view.selection = "old";
  h.view.load(h.cx);
  await h.flush();
  assert.equal(h.view.selection, null);
});

test("app frame shows literal HTML and copies the selected source through its toolbar", async () => {
  const h = host("fleece", { terminal: "t1", overlay: "overlay1" });
  h.view.data = h.state.reply;
  h.view.selection = "**bold**";
  h.view.render(h.cx);
  const markdown = h.nodes.find((node) => node.calls.markdown);
  assert.equal(markdown?.calls.raw_html?.[0], false);
  assert.equal(typeof markdown?.calls.on_selection_change?.[0], "function");
  const copy = h.nodes.find((node) => node.calls.id?.[0] === "x-copy-selection");
  assert.ok(copy);
  // A selection-clear callback can arrive after this rendered button was pressed.
  h.view.selection = null;
  copy.calls.on_click![0]({}, h.cx);
  await h.flush();
  assert.deepEqual(h.executions[0], ["clip", "--text", "**bold**"]);
  h.view.onKey({ key: "y" }, h.cx);
  await h.flush();
  assert.deepEqual(h.executions[1], ["copy", "--terminal", "t1", "--turn", "2"]);
});

test("app frame relays only the selection and never submits it", async () => {
  const h = host("fleece", { terminal: "t1", overlay: "overlay1" });
  h.state.agents.push({ address: "t2", tab: "tab1", space: "space1", status: "idle", since: 1000 });
  h.view.data = h.state.reply;
  h.view.selection = "selected excerpt";
  h.view.render(h.cx);
  const relay = h.nodes.find((node) => node.calls.id?.[0] === "x-relay-selection");
  assert.ok(relay);
  relay.calls.on_click![0]({}, h.cx);
  await h.flush();
  assert.deepEqual(h.executions[0], ["clip", "--text", "selected excerpt"]);
  assert.deepEqual(h.closed, ["overlay1"]);
  assert.deepEqual(h.commands, [
    { name: "pane.focus", args: { terminal: "t2" } },
    { name: "terminal.paste", args: undefined },
  ]);
});

test("app palette opens both Fleece surfaces without a running dock", () => {
  for (const name of ["fleece", "fleece-dock"]) {
    const manifest = JSON.parse(readFileSync(new URL(`../app/mods/${name}/mod.json`, import.meta.url), "utf8"));
    assert.ok(manifest.palette.some((entry: any) => entry.command === "mod.open" && entry.args?.name === name));
    if (name === "fleece") assert.equal(manifest.focusable, true);
  }
});
