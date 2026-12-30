// Loaded only by the synthetic Pi test to exercise Pi's real branch transition without a model summary.
export default function navigateFixture(pi) {
  pi.registerCommand("fixture-branch", {
    description: "Navigate to the first completed synthetic turn",
    async handler(_args, ctx) {
      const target = ctx.sessionManager.getBranch().find(entry => entry.type === "message" &&
        entry.message.role === "assistant" && entry.message.stopReason === "stop");
      if (!target) throw new Error("Missing completed synthetic turn");
      const result = await ctx.navigateTree(target.id, { summarize: false });
      if (!result.cancelled) ctx.ui.notify("Fixture branch active", "info");
    },
  });
}
