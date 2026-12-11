#!/usr/bin/env node
/**
 * nolan — direct your app, get a film.
 *
 *   nolan demo.screenplay.json                  film the first cut
 *   nolan demo.screenplay.json --cut=hero       film a named cut
 *   nolan demo.screenplay.json --out=docs       where the files land
 *   nolan demo.screenplay.json --style=mine.json
 *   nolan verify demo.screenplay.json           resolve every target, film nothing
 *   nolan flashcheck out/demo-full.gif          find frames that show and snap back
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { render, verify, restyle, DEFAULT_STYLE } from "../src/render.mjs";
import { lint } from "../src/lint.mjs";
import { flashcheck } from "../src/flash.mjs";
import { buildFeedbackUrl, openUrl, redactPaths } from "../src/feedback.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * Print the one-line "say something about this" prompt, pre-written so the
 * summary is already typed. Failures only — a successful run doesn't need a nag.
 */
const inviteFeedback = (summary, quiet) => {
  if (quiet) return;
  console.error(`↳ nolan wrong about this? nolan feedback ${JSON.stringify(redactPaths(summary))}`);
};

const USAGE = `nolan — screenplay-driven demo films for web apps

  nolan <screenplay.json> [options]        film it
  nolan verify <screenplay.json> [opts]    check every target still resolves
  nolan lint <screenplay.json> [--strict]  check the writing craft (no browser)
  nolan flashcheck <film> [--frames=<dir>] find frames that show and snap back
  nolan restyle <segments.json> [opts]     re-caption a saved master (no re-film)
  nolan feedback "<what happened>"         file it as a GitHub issue, prefilled

Options
  --cut=<name>     which cut to film (default: the first in "cuts")
  --out=<dir>      output directory   (default: <screenplay dir>/out)
  --style=<path>   style document     (default: ${DEFAULT_STYLE})
  --overlay=<how>  captions 'burn' (default) or 'post' — post keeps a clean
                   master + segments so restyling is a re-encode, not a re-film
  --print          feedback only: print the issue URL instead of opening it
                   (automatic when stdout isn't a TTY, or CI is set — so an
                   agent gets a link to hand its human, not a hijacked browser)
  --with-context=<path>
                   feedback only: attach a file to the issue. Off by default and
                   never sticky — nothing about your app is sent without it.
  --on-drift=<p>   verify only: what to do when a target no longer resolves —
                   'fail' (default, exit non-zero — the CI gate),
                   'warn'  (report it, exit 0 — a heads-up you don't own), or
                   'refresh' (report it, and re-render if the demo still resolves)
  --frames=<dir>   flashcheck only: write before/flash/after stills for each hit
  --quiet          only print errors

Surfaces — five beats put words on screen, and they are not interchangeable
  say     the caption bar. Duration DERIVED from the text. Restylable. Linted.
  card    a full-screen title card. Fixed 'ms' you author — it does NOT scale
          with its text, and lint does not inspect it.
  cut     a titled scene change. Requires a 'url' and navigates, so it is not
          a free title card — use 'card' for a title over the current page.
  actor   the presenter chip.
  step    the how-to progress rail (needs 'steps.show' in the style).

  Only 'say' and the style's 'frame' are restylable: restyle re-composites them
  over a clean master, so card and cut text is already burned in and needs a
  re-film.

  timing.readingSpeed is MILLISECONDS PER CHARACTER — a higher number is a
  slower film.

Docs: https://github.com/richardofortune/nolan`;

async function main(argv) {
  const args = argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return args.length ? 0 : 1;
  }

  const flag = (n) => {
    const hit = args.find((a) => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : undefined;
  };
  const opts = {
    cut: flag("cut"),
    out: flag("out"),
    style: flag("style"),
    overlay: flag("overlay"),
    quiet: args.includes("--quiet"),
  };

  const command = ["verify", "restyle", "lint", "flashcheck", "feedback"].includes(args[0]) ? args[0] : null;
  const positional = args.filter((a) => !a.startsWith("--") && a !== command);

  // Ahead of the file guard: feedback's positional is a sentence, not a path,
  // so "no screenplay given" would be nonsense here.
  if (command === "feedback") {
    const message = positional.join(" ").trim();
    if (!message) {
      console.error('nolan: say what happened — nolan feedback "restyle only recolours captions"\n');
      return 1;
    }

    let context;
    const ctxPath = flag("with-context");
    if (ctxPath) {
      try {
        context = { name: basename(ctxPath), text: readFileSync(ctxPath, "utf8") };
      } catch (err) {
        console.error(`nolan: can't read --with-context=${ctxPath} — ${err.code ?? err.message}`);
        return 1;
      }
    }

    const url = buildFeedbackUrl({
      message,
      context,
      meta: { nolan: VERSION, node: process.version, platform: process.platform, arch: process.arch },
    });

    // Print rather than open when nobody's watching a browser.
    const print = args.includes("--print") || !process.stdout.isTTY || Boolean(process.env.CI);
    if (print || !(await openUrl(url))) {
      console.log(url);
      return 0;
    }
    if (!opts.quiet) console.log("Opened a prefilled issue — read it over, then hit submit.");
    return 0;
  }

  const file = positional[0];
  if (!file) {
    console.error(`nolan: no ${command === "restyle" ? "segments file" : command === "flashcheck" ? "film" : "screenplay"} given\n`);
    console.log(USAGE);
    return 1;
  }

  if (command === "restyle") {
    await restyle(file, opts);
    return 0;
  }

  if (command === "flashcheck") {
    // Reads the pixels, which lint and verify never do. A hit is a picture
    // that showed and snapped back — so far always a background state leaking
    // between two overlays.
    const hits = flashcheck(file, { framesDir: flag("frames") });
    if (!hits.length) {
      console.log("✓ no flashes — nothing shows and snaps back");
      return 0;
    }
    console.error(`✗ ${hits.length} flash(es):\n`);
    for (const h of hits) console.error(`  ${h.at.toFixed(2)}s  ${h.run} frame(s) / ${h.ms}ms`);
    console.error(
      "\nSomething showed and snapped back. Usually a bare page or the app between two overlays." +
        (flag("frames") ? ` Stills in ${flag("frames")}.` : " Re-run with --frames=<dir> to see it."),
    );
    inviteFeedback(`flashcheck: flagged ${basename(file)} and I think it's wrong`, opts.quiet);
    return 1;
  }

  if (command === "lint") {
    // Enforce the craft floor (docs/craft.md). Errors fail; warnings report but
    // pass unless --strict. `verify` checks the app; `lint` checks the writing.
    const strict = args.includes("--strict");
    const findings = lint(file);
    if (!findings.length) {
      console.log("✓ clean — reads like a person wrote it");
      return 0;
    }
    for (const f of findings) {
      console.error(`  ${f.sev === "error" ? "✗" : "⚠"} [${f.scene}] ${f.rule}: ${f.msg}`);
      if (f.text) console.error(`      ${JSON.stringify(f.text.length > 70 ? f.text.slice(0, 67) + "…" : f.text)}`);
    }
    const errors = findings.filter((f) => f.sev === "error").length;
    const warns = findings.length - errors;
    console.error(`\n${errors} error(s), ${warns} warning(s). The rules live in docs/craft.md.`);
    // Disagreement with a craft rule is exactly the signal the craft guide needs.
    inviteFeedback(`lint: ${findings[0].rule} fired on ${basename(file)} and I disagree`, opts.quiet);
    return errors || (strict && warns) ? 1 : 0;
  }

  if (command === "verify") {
    // Same drift detector, different response — because who owns the failure
    // differs. `fail` gates a build you control; `warn`/`refresh` suit
    // walkthroughs of sites you don't, where a red X you can't action is wrong.
    const policy = (flag("on-drift") ?? "fail").toLowerCase();
    if (!["fail", "warn", "refresh"].includes(policy)) {
      console.error(`nolan: --on-drift must be fail | warn | refresh (got "${policy}")`);
      return 1;
    }
    const problems = await verify(file, opts);

    if (!problems.length) {
      console.log("✓ every target resolves — this screenplay still describes the app");
      if (policy === "refresh") {
        console.log("· no drift — refreshing the walkthrough…");
        await render(file, opts);
      }
      return 0;
    }

    // Drift found. Report it either way; the exit code and tone are the policy.
    const mark = policy === "fail" ? "✗" : "⚠";
    console.error(`${mark} ${problems.length} target(s) no longer resolve:\n`);
    for (const p of problems) console.error(`  [${p.scene}] ${p.beat}: ${p.error}`);

    const drifted = `verify: targets stopped resolving in ${basename(file)}`;
    if (policy === "fail") {
      console.error("\nThe app moved under the screenplay. Update the beats, or the demo will lie.");
      inviteFeedback(drifted, opts.quiet);
      return 1;
    }
    console.error(
      "\nThe target moved. " +
        (policy === "refresh"
          ? "Can't refresh a broken walkthrough — update the beats to re-enable it."
          : "This walkthrough may be stale until the beats are updated.") +
        " (--on-drift=" + policy + ", not failing)",
    );
    inviteFeedback(drifted, opts.quiet);
    return 0;
  }

  await render(file, opts);
  return 0;
}

main(process.argv)
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("✗", err.message);
    // Outside main(): no command or file in scope, so the message is the summary.
    inviteFeedback(err.message, process.argv.includes("--quiet"));
    process.exit(1);
  });
