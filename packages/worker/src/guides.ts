import { Hono } from "hono";
import { html, raw } from "hono/html";
import type { Env } from "./types.js";
import { BLOG_CSS } from "./blog.js";
import { cacheStaticHTML } from "./edge-cache.js";

const app = new Hono<{ Bindings: Env }>();

export type GuidePage = {
  slug: string;
  /** <title> — includes the year for freshness signaling. */
  metaTitle: string;
  h1: string;
  description: string;
  datePublished: string;
  dateModified: string;
  /** Inner HTML of the article, after the <h1>. */
  body: string;
  /** Rendered on the page AND emitted as FAQPage JSON-LD (must match). */
  faq: Array<{ q: string; a: string }>;
};

// Tone rule for every page here: factual, specific, no superlatives.
// Say what ccclub is NOT good for. Recommend competitors where they fit.

export const GUIDE_PAGES: GuidePage[] = [
  {
    slug: "claude-code-usage",
    metaTitle: "Claude Code Usage: Tokens, Cost and Cache Explained",
    h1: "Claude Code usage, explained",
    description:
      "What a Claude Code usage number counts — input, output and cache tokens — why cache dominates the total, and how to read it per day, week or agent.",
    datePublished: "2026-07-07",
    dateModified: "2026-12-25",
    body: `
      <p>Claude Code usage is counted in tokens of four kinds: input, output, cache writes and cache reads. Cache reads are usually by far the largest, so two trackers can report totals an order of magnitude apart for the same week just because one includes them and the other does not. Dollar figures are those tokens at public API prices, not a bill, unless you pay per token. To see your own numbers, run <code>/usage</code> in Claude Code or follow the <a href="/how-to-check-claude-code-usage">step-by-step walkthrough</a>.</p>

      <h2>The four counters behind every total</h2>

      <p>Each assistant response Claude Code appends to its transcript carries a usage record, and ccclub's collector lifts four fields out of it: input tokens, output tokens, cache-creation tokens, and cache-read tokens — plus the subset of cache writes made with a one-hour lifetime, where the record reports one. Those columns are stored exactly as found and then summed; every token figure ccclub displays anywhere is a sum of them and nothing else. A fifth counter, reasoning tokens, exists for agents whose thinking is reported on top of their output. Claude Code's output count already includes it, so for Claude Code that column stays at zero rather than counting the same tokens twice.</p>

      <p>The buckets behave nothing alike. Output tokens are the model writing. Input tokens are the genuinely new part of a request. The two cache counters are your conversation being re-sent: written once, then read back on every turn that follows. Past the first few exchanges of a session, they are most of the traffic.</p>

      <h2>Why cache tokens dominate Claude Code token usage</h2>

      <p>A coding agent re-sends its whole working context on each turn — instructions, file contents, tool results, the transcript so far. Prompt caching means that bulk is charged at a fraction of the input rate rather than the full one, but it is still counted, and it is counted again every turn. A total-tokens headline therefore grows with the length of the session squared, while the part you would recognise as your own typing barely moves at all.</p>

      <p>That is why ccclub keeps two token views instead of one. The default total includes cache; <code>ccclub --no-cache</code> in the terminal, and the <em>Include cache</em> switch on a group's dashboard, drop to input plus output. Neither is the honest one and the other a fiction — those cached tokens really were sent. They answer different questions. The cache-inclusive total tracks what a bill would reflect; the non-cache total tracks how much distinct material actually passed through the model, which is the fairer comparison between someone running one long session and someone running twenty short ones.</p>

      <h2>Tokens, cost and turns measure different things</h2>

      <p>A ccclub leaderboard row carries all three on purpose. Tokens measure volume. Cost converts that volume to dollars at public list prices, which makes it an estimate rather than a statement of what anyone was charged — <a href="/claude-code-cost">how that figure is built</a> is its own subject. Turns count the messages a person typed: ccclub counts human turns inside each 30-minute block, not the model's replies and not its tool calls, which is why a row can show millions of tokens against a dozen turns. The column that divides the first by the third — <code>$/Turn</code> in the CLI, <em>Avg Turn</em> on the web dashboard — is the closest thing on the board to a measure of how expensive one unit of intent has become.</p>

      <h2>A usage dashboard for today, 7 days, 30 days or all time</h2>

      <p>Everything in ccclub is scoped to a period. Bare <code>ccclub</code> prints today; <code>ccclub -d 1</code> is yesterday, <code>-d 7</code> the last seven days, <code>-d 30</code> the last thirty, and <code>-d all</code> everything that has ever been synced. The same five periods appear as a selector on each group's web page at <code>ccclub.dev/g/CODE</code>, next to an activity chart. Boundaries follow your machine's timezone, which the CLI sends with the request, so "today" means your today rather than UTC's.</p>

      <p>For a longer horizon there is <code>ccclub activity</code>: a GitHub-style heatmap of the last 53 weeks, computed entirely from local logs. It makes no network call, so it works before you have joined any group and keeps working offline.</p>

      <h2>A per-agent breakdown when you run more than one</h2>

      <p>Most people tracking this now have more than one agent installed. ccclub reads Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, and Antigravity from their local logs by default, and Cursor through an explicit opt-in, because Cursor writes no local usage files at all. Each usage block is tagged with the agent that produced it, so the board can show an Agents column with each member's mix and a split of who is currently active in which tool. That tagging is also what makes <code>ccclub --no-cache</code> behave correctly across agents: the non-cache figure follows each source's own output and reasoning conventions instead of assuming everyone reports tokens the way Claude Code does.</p>

      <h2>What Claude Code reports about itself</h2>

      <p><code>/usage</code> inside Claude Code is the first-party view, which its command reference sums up as session cost, plan limits and activity stats. <code>/cost</code> is an alias for it, and so is <code>/stats</code>, which opens on the Stats tab. (<a href="https://code.claude.com/docs/en/commands" rel="noopener">code.claude.com/docs/en/commands</a>, read 2026-12-25.) Paid plans get one thing more: recent consumption attributed to skills, subagents, plugins and individual MCP servers. That answers a question none of the columns discussed here do — not how much, but which part of your setup is responsible for it.</p>

      <p>Two qualifications, both from the cost documentation rather than the command reference. It calls its figures approximate rather than exact. And the breakdown is derived locally, from the transcripts on one computer, so a second machine or anything done in the Claude app is simply outside its field of view. (<a href="https://code.claude.com/docs/en/costs" rel="noopener">code.claude.com/docs/en/costs</a>, read 2026-12-25.)</p>

      <h2>Where the raw records live</h2>

      <p>Claude Code keeps one JSONL transcript per session under <code>~/.claude/projects/</code>, one directory per project, as its own file-layout reference sets out. Those files hold the entire conversation — that is the point of them — which is why local reporting tools parse the usage fields and leave the message bodies untouched. ccclub aggregates its four counters into 30-minute blocks before anything is uploaded, together with model names, the cost estimate, and call and turn counts. <code>ccclub show-data</code> prints that payload on your screen before it is sent anywhere, and is the honest way to check the claim rather than take it.</p>

      <h2>Comparing your usage with other people's</h2>

      <p>A single-machine figure tells you how much, never whether that is a lot. The official answer for organisations is the admin analytics that come with Team and Enterprise seats. The informal answer is a shared board: everyone runs <code>npx ccclub init</code> or <code>join</code>, and the group sees one ranking of tokens, estimated cost and agent mix, updated without anyone exporting anything. It is built for curiosity among people who know each other, not for reporting — token counts measure activity and spend, and nothing about whether the work was any good.</p>
    `,
    faq: [
      {
        q: "How do I see my Claude Code usage quickly?",
        a: "Run /usage inside Claude Code. It carries a cost figure for the current session, bars for your plan allowances, and activity statistics; /cost is an alias for it, and /stats opens it on the Stats tab. On a paid plan it also attributes recent consumption to skills, subagents and MCP servers.",
      },
      {
        q: "Where does Claude Code store usage logs locally?",
        a: "In JSONL session transcripts under ~/.claude/projects/, one directory per project. Each assistant response carries its model and token counts, which is what tools like ccusage and ccclub read — they never need the message text.",
      },
      {
        q: "Why is my total token count so much larger than what I typed?",
        a: "Because cache tokens are counted too. A coding agent re-sends its working context every turn, so cache reads and writes accumulate with the length of the session and quickly dwarf your own input. Use ccclub --no-cache, or the Include cache switch on the dashboard, to see input plus output only.",
      },
      {
        q: "How can I see Claude Code costs if I'm on Pro, Max or Ultra?",
        a: "Subscriptions don't bill per token, so every tool showing dollars is estimating the API-equivalent value of your tokens at public pricing. ccusage reports it locally; ccclub additionally shows how that value compares with your plan price as a Monthly ROI column.",
      },
      {
        q: "Can I see my teammates' Claude Code usage?",
        a: "Team and Enterprise plans include official admin usage analytics. Failing that, each person can opt into a shared board: ccclub syncs aggregated numeric summaries from local logs into a group leaderboard, with no accounts and no upload of prompts or code.",
      },
      {
        q: "Do usage-tracking tools upload my code or prompts?",
        a: "The local transcripts do contain conversation data, but reporting tools read only the usage metadata beside it. ccusage documents no upload of your usage at all, only an anonymous daily ping you can switch off. ccclub sends numeric summaries — tokens, estimated cost, model names, turn counts — and ccclub show-data prints exactly that payload first.",
      },
    ],
  },
  {
    slug: "how-to-check-claude-code-usage",
    metaTitle: "How to Check Claude Code Usage: A Step-by-Step Guide",
    h1: "How to check Claude Code usage",
    description:
      "Check Claude Code usage in order: the built-in /usage screen, the local transcripts, then ccclub for a dated history — and how to read what you get.",
    datePublished: "2026-09-29",
    dateModified: "2026-12-25",
    body: `
      <p>To check your Claude Code usage, type <code>/usage</code> at the Claude Code prompt: it shows this session's cost, how much of your plan limits you have used, and when they reset. For totals by day, run <code>npx ccusage@latest claude daily</code> in a terminal, which reads the logs Claude Code already keeps on your machine. The steps below go from the quickest answer to the most detailed, so stop at the one that answers your question.</p>

      <h2>Step 1: ask Claude Code, in the session</h2>

      <p>Type <code>/usage</code> at the prompt. Anthropic's command reference describes what comes back as session cost, plan usage limits and activity stats. It lists <code>/cost</code> and <code>/stats</code> as aliases, the second opening on the Stats tab — worth knowing, because plenty of older write-ups still present them as three separate features. (<a href="https://code.claude.com/docs/en/commands" rel="noopener">code.claude.com/docs/en/commands</a>, read 2026-12-25.) On a Pro, Max, Ultra, Team or Enterprise plan the screen also breaks down what has been driving your limits recently, and <kbd>d</kbd> and <kbd>w</kbd> toggle that breakdown between the last 24 hours and the last 7 days.</p>

      <p>Two things the cost documentation is explicit about, and that change how much weight to put on the answer: the figures are approximate, and they come from the session history stored on the machine you are sitting at. A second laptop, a work desktop, or anything done on claude.ai is not in them. (<a href="https://code.claude.com/docs/en/costs" rel="noopener">code.claude.com/docs/en/costs</a>, read 2026-12-25.)</p>

      <h2>Step 2: get a written report out of it</h2>

      <p>If you want something to read rather than a screen to squint at, the same documentation describes <code>/insights</code>: it analyses recent sessions on that machine and writes an HTML report to <code>~/.claude/usage-data/report.html</code>, keeping a timestamped copy of each run. Note what it is and is not — the documentation calls it a report on how you work rather than how many tokens you have used, covering what you work on, friction points such as misunderstood requests or buggy code, and suggestions for using Claude Code more effectively. It also costs tokens to produce, since the analysis runs through your own account.</p>

      <p>For a number that is in front of you permanently instead of on demand, Claude Code passes its status line script a <code>rate_limits</code> object with your seven-day percentage, and your five-hour one on plans that still have that window, for subscription accounts, after the first API response of a session. Writing that script is a small job, and <a href="/claude-code-statusline">ccclub ships one</a> if you would rather not.</p>

      <h2>Step 3: know where the raw data is</h2>

      <p>Everything past this point reads the same source: the JSONL transcripts Claude Code writes under <code>~/.claude/projects/</code>, one directory per project and one file per session. Every assistant response in those files carries the model it used and its token counts. You can grep them yourself; it is not pleasant, but it means no tool below needs any access you have not already granted it, and it means you can verify any claim any of them makes.</p>

      <p>If you have set <code>CLAUDE_CONFIG_DIR</code>, or your install uses <code>~/.config/claude/projects</code>, that is where to look instead. Tools that read these files check both locations.</p>

      <p>These files do not last. Claude Code deletes transcripts older than its <code>cleanupPeriodDays</code> setting, 30 days by default, so a tool you install today can only see back that far. (<a href="https://code.claude.com/docs/en/claude-directory" rel="noopener">code.claude.com/docs/en/claude-directory</a>, read 2026-12-25.)</p>

      <h2>Step 4: turn the files into a dated history</h2>

      <p>The transcripts have no notion of "last week". Something has to sum them. For your own numbers only, ccusage is the established choice, and nothing from your logs leaves the machine. For a history that also compares against other people, this is ccclub, and setup is one command:</p>

      <pre><code>npx ccclub init</code></pre>

      <p>That asks for a display name, creates a group with a six-letter invite code, detects which agents you have logs for, and installs the automatic sync. No account, no email, no configuration file to edit. Once it has run:</p>

      <pre><code>ccclub                 # today
ccclub -d 1            # yesterday
ccclub -d 7            # last 7 days
ccclub -d 30           # last 30 days
ccclub -d all          # everything synced
ccclub --json          # the same data as JSON, for scripts and agents</code></pre>

      <p>The same periods are on the web page every group gets at <code>ccclub.dev/g/CODE</code>. For the shape of your year rather than a table, <code>ccclub activity</code> draws a heatmap of the last 53 weeks on your own machine, without uploading anything.</p>

      <h2>Step 5: check what leaves the machine, before it does</h2>

      <p>Anything that compares you with other people has to send something. Run <code>ccclub show-data</code> and it prints the last five 30-minute blocks in full, field by field: token counts, the estimated cost, model names, call and turn counts, under a heading saying that is exactly what gets uploaded. Those five are a sample, not the payload — what follows them is a set of all-time totals. But the sample is the point: every other block carries the same fields, and nothing else is taken from your logs. No prompts, no code, no file paths, no project names. Beside the blocks, ccclub sends your display name, your Claude limit percentages when it can read them, and, from versions after 0.10.0, its own version, your operating system, the Node.js major version and the command. Reading that output takes a minute and is a better basis for trusting the tool than any sentence on this page.</p>

      <h2>Step 6: read the number you got</h2>

      <p>Three things trip people up at the end of this, and all three are about interpretation rather than measurement.</p>

      <ul>
        <li><strong>The big total is mostly cache.</strong> Cache reads and writes are counted alongside input and output, and on long sessions they dominate everything else. <code>ccclub --no-cache</code> drops to input plus output; the two numbers will not be close, and neither is wrong. Why that gap exists is covered in <a href="/claude-code-usage">what a usage number counts</a>.</li>
        <li><strong>The dollar figure is not a bill.</strong> On a subscription nothing is charged per token, so every tool showing dollars is pricing your tokens at public API list rates. It is a useful unit for comparison and a bad one for accounting — see <a href="/claude-code-cost">how the estimate is built</a>.</li>
        <li><strong>One machine is one machine.</strong> Both the built-in screen and any local tool see the logs in front of them. If you use Claude Code on two computers, you have two partial answers, and only syncing them somewhere gives you one.</li>
      </ul>

      <p>And the ceiling question is a different question. If what you actually want to know is how much of your allowance is left rather than how much you have used, that lives in <a href="/claude-code-limits">the rate-limit windows</a>, not in any of the totals above.</p>
    `,
    faq: [
      {
        q: "What is the fastest way to check Claude Code usage?",
        a: "Type /usage at the Claude Code prompt. Its documentation describes the screen as session cost, plan usage limits and activity stats; /cost is an alias, and /stats opens the same screen on its Stats tab. Nothing needs to be installed and it answers the question for the current machine immediately.",
      },
      {
        q: "How do I check Claude Code usage for last week or last month?",
        a: "The built-in screen covers the recent window, not arbitrary ranges. For dated history, a tool has to sum the local transcripts: ccusage prints daily and monthly tables locally, and ccclub gives you ccclub -d 7, -d 30 and -d all plus the same periods on a web page.",
      },
      {
        q: "Can I check Claude Code usage without installing anything?",
        a: "Yes — /usage covers the current machine and current window, and the raw transcripts under ~/.claude/projects/ are readable with any tool you already have. You only need something installed when you want those files summed into days, weeks or a comparison.",
      },
      {
        q: "Does checking usage this way share my data with anyone?",
        a: "Reading /usage and reading your own transcripts share nothing. ccusage documents no upload of your usage. ccclub does upload, because a shared board needs it, but only aggregated numeric blocks — run ccclub show-data to see the exact payload before deciding.",
      },
      {
        q: "Why do two tools give me different Claude Code usage totals?",
        a: "Almost always because one includes cache tokens in its headline and the other does not, or because one prices tokens at list rates the other does not use. Compare like for like: check whether cache is included, and whether the dollar figure is an estimate or a real charge.",
      },
    ],
  },
  {
    slug: "claude-code-limits",
    metaTitle: "Claude Code Limits: 5-Hour Window, Weekly Caps & Reset Times",
    h1: "Claude Code limits, explained",
    description:
      "How Claude Code limits work: the 5-hour window (verified Ultra accounts have none), the weekly caps, when each one resets, and how to see where you stand.",
    datePublished: "2026-07-07",
    dateModified: "2026-12-25",
    body: `
      <p>Claude Code has two main limits on a paid plan: a five-hour limit, which starts with your first message and resets in full five hours later, and a weekly limit, which resets at a fixed time assigned to your account. Some plans add a separate weekly limit for Fable, and verified Ultra accounts have no five-hour limit at all. Run <code>/usage</code> in Claude Code to see which ones apply to you and when each resets.</p>

      <p>What this page says about Anthropic's behaviour was checked against its documentation and help center on 2026-12-25. Limits change; <code>/usage</code> is always the authority for your account.</p>

      <h2>How the 5-hour session limit works</h2>

      <p>The period starts when you send your first message, and the limit resets in full five hours later. That is how Anthropic's help center describes it. (<a href="https://support.claude.com/en/articles/11647753" rel="noopener">support.claude.com</a>, read 2026-12-25.) Its status-line documentation calls the same thing a rolling window, which fits in the sense that it is not a daily quota and has no calendar boundary: several can pass inside one working day. A status line receives it as <code>rate_limits.five_hour</code>, with a used percentage from 0 to 100 and a <code>resets_at</code> timestamp in epoch seconds. (<a href="https://code.claude.com/docs/en/statusline" rel="noopener">code.claude.com/docs/en/statusline</a>, read 2026-12-25.)</p>

      <h2>Ultra has no 5-hour limit, once the account is verified</h2>

      <p>Anthropic's changelog entry of 30 October 2026 renames Max 20x to Ultra, still $200 a month on the web, and says it has no five-hour limit for verified accounts. (<a href="https://claude.com/changelog/ultra-plan" rel="noopener">claude.com/changelog/ultra-plan</a>, read 2026-12-25.) Verification is automatic and based on things like account and payment history. Until it happens a temporary limit applies, and confirming a phone number at checkout is a separate step that does not lift it. To check, open Settings &gt; Usage in Claude: if there is no Current session bar, the account is verified. (<a href="https://support.claude.com/en/articles/17728952" rel="noopener">support.claude.com</a>, read 2026-12-25.)</p>

      <p>The $100 Max plan keeps its five-hour limit. On an account without one, the usage endpoint reports <code>five_hour</code> as <code>null</code> and the status-line payload carries only <code>rate_limits.seven_day</code>.</p>

      <h2>The weekly window on top of it</h2>

      <p>Behind the session window sits a weekly one, exposed in the same payload as <code>rate_limits.seven_day</code>. It resets at a fixed day and time that Anthropic assigns to your account, regardless of when you use Claude or when your subscription began. The two are consumed simultaneously, not in sequence, and Anthropic's error reference is direct about the consequence: a single burst of heavy activity — a large workflow fanout, say — can exhaust the weekly allowance before the session window has even reset. In that case waiting five hours does nothing for you.</p>

      <p>Both are shared across models, so switching to another model does not restore access to either.</p>

      <h2>The per-model weekly limit</h2>

      <p>The third ceiling is scoped. Anthropic's usage API reports it as a weekly limit attached to a particular model family, labelled with that model's display name. Today the help center describes one for Fable on Max and Ultra, and the documented error messages also include "You've hit your Opus limit" and "You've hit your Sonnet limit". Unlike the session and weekly windows, this one has an escape hatch that costs nothing: switching to a model outside that family with <code>/model</code> keeps you working. The documentation notes the price of doing so, which is that each model keeps its own prompt cache, so the first request after the switch re-reads the whole conversation with no cache hits.</p>

      <h2>What hitting a limit looks like</h2>

      <p>The messages are specific, and each one carries its own reset time — "You've hit your session limit · resets 3:45pm", "You've hit your weekly limit · resets Mon 12:00am". Claude Code blocks further requests until that moment. Recent versions can also warn you on the way down, with a line such as "You've used 85% of your session limit", and can hold an interactive session open and continue the interrupted task shortly after the reset rather than making you come back to it. (<a href="https://code.claude.com/docs/en/errors" rel="noopener">code.claude.com/docs/en/errors</a>, read 2026-12-25.)</p>

      <h2>When the limits reset</h2>

      <p>There is no shared midnight reset. The five-hour limit comes back five hours after the message that started it, the weekly one at your account's own fixed time. Both times are in <code>/usage</code> and in the status-line payload. If the usage endpoint is itself rate limited when you ask, Anthropic's cost documentation says <code>/usage</code> falls back to the last bars it loaded on that machine within the past 60 minutes and labels them as last-known rather than pretending they are live. (<a href="https://code.claude.com/docs/en/costs" rel="noopener">code.claude.com/docs/en/costs</a>, read 2026-12-25.)</p>

      <h2>What the limits actually count</h2>

      <p>Everything you do with Claude under one account draws on the same limits: claude.ai, the desktop app and Claude Code together. What Anthropic publishes about their size is relative. Max is five times Pro, per five hours and per week; Ultra is ten times Pro per week. It does not give a token quota for either window, and effective capacity is not a fixed number anyway: it moves with model choice and with how much context each request carries. The practical shape of it is that a heavyweight model consumes the allowance far faster than a small one, and that long conversations are expensive in a compounding way, because every turn re-sends what came before. The percentages in <code>/usage</code> are the only authoritative measure of where you stand.</p>

      <h2>How ccclub reads your limits</h2>

      <p>ccclub does not scrape <code>/usage</code> or guess from your logs. During a sync it asks Anthropic's own usage endpoint for your percentages, authenticating with the OAuth credentials Claude Code already stored in the macOS Keychain — no second login, and the token is sent only to Anthropic, the service that issued it, and is never uploaded to ccclub. It reads the five-hour and seven-day utilisation figures from that response, plus any model-scoped weekly entry, and writes them to a small cache under <code>~/.ccclub/</code> with a five-minute freshness window. The <a href="/claude-code-statusline">Claude Code statusline</a> then renders that cache without ever making a request of its own. On an account with no five-hour window it shows 7d alone rather than a misleading 0%.</p>

      <p>Three honest limitations follow from that design. It is macOS-only, because the Keychain is where the credential lives. It covers Claude only; ccclub does not read the limits of any other agent. And it is a periodic reading rather than a live monitor: past three hours the numbers render dimmed with a trailing marker, and past twelve they are not shown at all, since a percentage that old describes a window which has since emptied and refilled. If you want alerts or burn-rate predictions, a dedicated real-time monitor is the right tool, not this.</p>

      <h2>What to do when you are close</h2>

      <ul>
        <li><strong>Match the model to the task.</strong> Mechanical edits and lookups do not need your most capable model, and model choice is the single largest lever on how fast an allowance drains.</li>
        <li><strong>Keep contexts short.</strong> Start a fresh session for an unrelated task and use <code>/compact</code>; re-sending an enormous conversation on every turn is what empties a window fastest.</li>
        <li><strong>Batch related questions</strong> rather than trickling out many small turns, each of which pays the context cost again.</li>
        <li><strong>Switch families if the limit is model-scoped.</strong> A Fable, Opus or Sonnet limit leaves the rest of the lineup available; a session or weekly limit does not.</li>
        <li><strong>Buy or request usage credits.</strong> <code>/usage-credits</code> — previously named <code>/extra-usage</code> — opens the setting for metered usage beyond the allowance on Pro, Max and Ultra, or sends a request to an admin if you are on Team or Enterprise without billing access.</li>
        <li><strong>Let it wait.</strong> On recent versions Claude Code can hold the session and resume the interrupted task at the reset time, which is usually better than restarting the task cold.</li>
      </ul>

      <p>For the pattern rather than the moment, <a href="/claude-code-usage">read your own usage numbers</a> over 7 and 30 days: they show whether the sessions that cost you the most are the ones you would have guessed.</p>
    `,
    faq: [
      {
        q: "How does the Claude Code 5-hour limit work?",
        a: "It starts with your first message and resets in full five hours later. If you use up the allowance before then, Claude Code blocks further requests until the reset time shown in the message. The allowance is shared across models, so switching models does not restore access. Verified Ultra accounts do not have this limit.",
      },
      {
        q: "Does the Claude Ultra plan have a 5-hour limit?",
        a: "Not on a verified account. Ultra (formerly Max 20x) has no five-hour limit once Anthropic has verified the account, which happens automatically; until then a temporary limit applies. If Settings > Usage shows no Current session bar, you are verified. Ultra still has a weekly limit across all models and a separate weekly limit for Fable.",
      },
      {
        q: "When does the Claude Code limit reset?",
        a: "The five-hour limit resets five hours after the first message that started it. The weekly limit resets at a fixed day and time assigned to your account, and stays there regardless of when you use Claude. /usage shows the exact time for both.",
      },

      {
        q: "How many tokens do you get per 5-hour window?",
        a: "Anthropic's documentation publishes no fixed token quota, and effective capacity shifts with model choice and context size — a heavyweight model drains the allowance far faster than a small one. The percentages in /usage are the only authoritative measure.",
      },
      {
        q: "How do I check how close I am to my Claude Code limit?",
        a: "Run /usage for the live percentages. For continuous visibility, a status line can display the rate_limits fields Claude Code passes it, or ccclub's statusline can show the 5h and 7d percentages it fetched from Anthropic's usage endpoint during the last sync.",
      },
      {
        q: "Can I keep working after hitting a limit?",
        a: "It depends which limit. A model-scoped limit, such as the one for Fable, leaves other model families available via /model. A session or weekly limit does not: you wait for the reset, turn on usage credits with /usage-credits, or let Claude Code hold the session and continue automatically once the window resets.",
      },
      {
        q: "Why am I hitting Claude Code limits faster than before?",
        a: "Capacity depends on model and context size, and long conversations re-send everything that came before on every turn, so the same amount of work costs more late in a session than early. Anthropic has also adjusted limit levels over time; /usage reflects the current policy rather than any figure published earlier.",
      },
      {
        q: "Do Claude Code weekly limits exist on every plan?",
        a: "On paid plans with included usage, yes: a weekly limit across all models, and on some plans, Max and Ultra among them, a separate weekly limit for Fable. A usage-based Enterprise plan has no per-seat limits because it is billed by consumption. API pay-per-token usage has rate limits but no subscription-style weekly window.",
      },
    ],
  },
  {
    slug: "claude-code-cost",
    metaTitle: "Claude Code Cost: How Much Am I Actually Spending?",
    h1: "Claude Code cost, and what the number means",
    description:
      "How a Claude Code cost figure is built — list-price table, the four token buckets, provider-reported costs — and why on a subscription it is not a bill.",
    datePublished: "2026-09-29",
    dateModified: "2026-12-25",
    body: `
      <p>On a subscription, Claude Code costs the price of the plan — $20 a month for Pro, $100 for Max, $200 for Ultra, billed monthly in the US — plus any usage credits you choose to buy. With an API key you pay per token instead. The dollar figure in a usage tracker is something else: your tokens multiplied by public API prices, which on a subscription is not what you paid. This page explains how ccclub builds that figure and what you can conclude from yours.</p>

      <h2>On a subscription, nobody is charging you per token</h2>

      <p>If you are on Pro, Max or Ultra, the usage your plan includes is not priced per token by anyone. The dollar amount any tracker shows is what those tokens <em>would have cost</em> had they been billed at public API list rates. Call it API-equivalent value. It is a real quantity and a useful one — it is comparable across days, across people and against a monthly plan price — but it is not an invoice and nothing reconciles against it.</p>

      <p>Claude Code says the same thing about its own screen. Its cost documentation describes the session figure as computed locally from token counts at list price, calls it an estimate, and tells subscribers that it is not their bill. (<a href="https://code.claude.com/docs/en/costs" rel="noopener">code.claude.com/docs/en/costs</a>, read 2026-12-25.) Any tool reading the same logs inherits the same caveat.</p>

      <h2>Where the prices come from</h2>

      <p>ccclub ships with a price table baked into the package, so a fresh install can compute costs before it has spoken to anything. On top of that it fetches an updated table from <code>ccclub.dev/api/pricing</code> at most once a day, using a conditional request so an unchanged table costs a round trip and nothing more. The server side of that endpoint refreshes nightly from the LiteLLM price feed. The fetched table is overlaid on the bundled one rather than replacing it, so a model the feed has dropped keeps its price instead of silently becoming free.</p>

      <p>Two consequences worth knowing. The table is keyed by normalised model ID. A dated or suffixed variant is priced as the model it is a variant of; a model newer than the table is estimated from a representative of its family; and a name nobody publishes a price for, such as a local model, counts as $0 rather than a guess. And because the fetch is never on the critical path, being offline does not break cost calculation; you simply keep using the table you already had.</p>

      <h2>The formula</h2>

      <p>Prices are per million tokens, and each bucket is charged at its own rate:</p>

      <pre><code>cost = ( input       x input rate
       + output      x output rate
       + cache write x cache-write rate
       + cache read  x cache-read rate ) / 1,000,000</code></pre>

      <p>Four refinements sit on top of that. Cache writes made with a one-hour lifetime carry a premium over the standard write rate, so ccclub prices every write at the standard rate and then adds the difference for the one-hour subset only, clamped so a malformed log cannot claim more long-lived writes than it reported writes. Models that price the whole request differently once its input passes a threshold switch every rate for that request rather than applying a marginal band. Reasoning tokens, where a source reports them separately, are charged at the output rate. And requests served on a faster or cheaper service tier are multiplied by the rate the provider publishes for that tier and model. Claude Code and recent versions of Codex record the tier in the log, request by request; where Codex did not, ccclub falls back to <code>service_tier</code> in <code>~/.codex/config.toml</code>. A tier with no published rate is priced as standard.</p>

      <p>The arithmetic happens once, in the collector that parsed the entry, and the result is summed into 30-minute blocks. That is deliberate: the raw token counts are what gets stored, so a corrected price table can reprice history without anyone re-reading multi-gigabyte logs.</p>

      <h2>When the source reports its own cost</h2>

      <p>Some agents write a cost into their own logs. Where a source has historically treated that number as authoritative, ccclub uses it in preference to its own calculation — the provider knows its contract and ccclub only knows a public rate card. The rule is presence, not truthiness: a reported zero is a real answer, meaning the request was included and cost nothing, where the price table would have put a figure on it. A negative number is not a price at all — a refund line, or a parser reading the wrong field — so it is treated as absent and the calculated cost wins.</p>

      <h2>The ROI column</h2>

      <p>If you tell ccclub which plan you are on, the leaderboard adds a column comparing the two. Set it with <code>ccclub profile --plan pro</code>, <code>max100</code>, <code>max200</code> (the plan now called Ultra) or <code>api</code>. The definition is exactly one division: your estimated cost over the last 30 days, divided by the plan's monthly price, as a percentage. A row reading <code>$200/1610%</code> means a $200 plan against $3,220 of tracked usage at list prices.</p>

      <p>It is a blunt instrument and worth naming the ways it misleads. It is denominated in list prices, so it inherits every caveat above. It counts every agent ccclub tracks, not only the one your plan pays for, which flatters anyone running several. And a percentage below 100 does not mean you are wasting money — plenty of people get their money's worth from a plan they use lightly but at exactly the right moments.</p>

      <h2>How to read your own number</h2>

      <p>Do not go looking for a normal figure to compare against; the spread between people doing similar work is enormous, and ccclub is not going to invent a benchmark for you. Anthropic's cost documentation does publish one calibration point, for enterprise deployments — an average of around $13 per developer per active day — but that population is nothing like someone on a personal plan, and reading it as a target would be a mistake.</p>

      <p>Your own number is more useful read as a trend and a ratio. Compare this week with last week rather than with anyone else. Watch the per-turn column — <code>$/Turn</code> in the CLI, <em>Avg Turn</em> on the web dashboard — which divides cost by the messages you actually typed: when it climbs, it usually means sessions are running longer before you clear them, not that the work got harder. And if you want the comparison against other people anyway, that is what a group board is for — a handful of people you know is a far better reference class than an average.</p>

      <h2>What it will never tell you</h2>

      <p>Not real spending, not per-project attribution, and not whether the money was well spent. ccclub has no per-project cost report at all: the project chips on a leaderboard row are labels a member attaches to themselves, never anything derived from usage. And cost, like tokens, is a measure of activity. A cheap week where the right thing shipped beats an expensive one, and no column here can tell the difference.</p>
    `,
    faq: [
      {
        q: "Is the Claude Code cost shown by usage tools my real bill?",
        a: "Not on a subscription. Pro, Max and Ultra do not charge per token for the usage they include, so any dollar figure is your tokens priced at public API list rates — API-equivalent value, not an invoice. Claude Code's documentation says the same of its own session cost figure.",
      },
      {
        q: "How does ccclub calculate cost?",
        a: "Each token bucket is multiplied by its own per-million-token rate — input, output, cache write and cache read — with a premium added for one-hour cache writes and whole-request rates for models that price long context differently. Prices come from a bundled table overlaid with a daily refresh from the ccclub pricing endpoint.",
      },
      {
        q: "Why does ccclub sometimes use a cost from the agent instead of calculating one?",
        a: "Because some sources write an authoritative cost into their own logs, and the provider knows its own contract. A reported zero is honoured as a real answer, since the price table would put a cost on a request the provider included for free; a negative value is treated as missing and the calculated cost is used instead.",
      },
      {
        q: "What does the ROI percentage on the leaderboard mean?",
        a: "Estimated cost over the last 30 days divided by your plan's monthly price. $200/1610% means $3,220 of tracked usage at list prices against a $200 plan. It counts every agent ccclub tracks, not just the one your plan pays for, so read it as a rough ratio rather than a return.",
      },
      {
        q: "How much should Claude Code cost per month?",
        a: "There is no useful answer to that as a benchmark — the spread between people doing similar work is very wide. Read your own figure as a trend instead: this week against last week, and the $/Turn column, which usually rises because sessions are running long rather than because the work got harder.",
      },
    ],
  },
  {
    slug: "claude-code-statusline",
    metaTitle: "Claude Code Statusline: Limits, Rank and Cost in One Line",
    h1: "Claude Code statusline: what ccclub puts there",
    description:
      "A Claude Code statusline showing model, effort, your 5h and 7d limit percentages and your group rank — drawn from cache, with no network call to render.",
    datePublished: "2026-09-29",
    dateModified: "2026-12-25",
    body: `
      <p>The Claude Code statusline is the bar under the prompt, and it can show the output of any command: Claude Code hands your script a JSON payload on stdin and prints whatever comes back. ccclub uses it for two numbers that are otherwise a command away — how much of your rate limits you have spent, and where you sit on your group's board today. This page covers what that line contains, how it stays current, and what it deliberately refuses to do.</p>

      <h2>What the line shows</h2>

      <p>Up to three segments, separated by dim pipes, and every one of them optional:</p>

      <pre><code> Fable 5 xhigh | 5h: 15% / 7d: 43% / Fable: 8% | #11/67 $19.0</code></pre>

      <ul>
        <li><strong>Model and effort.</strong> The display name Claude Code passes in, with a parenthetical context size shortened so "(200K context)" does not eat the line, followed by the session's reasoning effort level when the current model has one. The effort word is coloured by intensity, so a session left on the highest setting is visible without reading it.</li>
        <li><strong>Limits.</strong> The percentage of your five-hour window and your seven-day window consumed, plus a third figure when a model-scoped weekly limit applies — labelled with whatever family name the API returns. On an account with no five-hour window, such as a verified Ultra one, the 5h figure is left out and the segment starts at 7d, rather than showing a 0% that would look like unused headroom. Each percentage turns amber at 60% and above, and red at 80% and above, which is the only warning the line gives.</li>
        <li><strong>Rank and cost.</strong> Your position on your first group's board for today and today's estimated cost, with the top three positions in gold, silver and bronze. The segment is wrapped in a terminal hyperlink, so in a terminal that supports them the rank is click-through to the group dashboard, and in one that does not it renders as ordinary text.</li>
      </ul>

      <p>Segments degrade independently. No group yet, an expired credential, a model with no effort knob — whatever is missing is simply absent, and the rest of the line still prints. If nothing at all is available, the statusline prints nothing rather than an error.</p>

      <h2>Turning it on and off</h2>

      <p><code>ccclub statusline on</code> writes a <code>statusLine</code> entry into <code>~/.claude/settings.json</code> pointing at <code>ccclub-statusline</code>, a small binary npm installs beside the main <code>ccclub</code> command. It is a separate executable on purpose: the main CLI pulls in an argument parser and a colour library that the render path has no use for, and this one runs on every turn. Because Claude Code has to be able to find that binary by name, the command requires ccclub to be installed globally and says so plainly instead of writing a setting that would silently do nothing.</p>

      <p><code>ccclub statusline off</code> removes the entry and records the decision. That record matters: ccclub will enable the statusline once, on its own, on a machine where nothing else is configured — and the opt-out marker is what stops that automatic path from ever bringing it back. Running <code>ccclub statusline</code> with no argument prints the current state and the command it would install.</p>

      <h2>Where the numbers come from</h2>

      <p>Mostly from disk. Out of the JSON Claude Code hands it, the renderer reads the model display name, the effort level and the <code>rate_limits</code> that session last saw; everything else comes from small cache files under <code>~/.ccclub/</code>, written by <code>ccclub sync</code>: the sync asks Anthropic's usage endpoint for your own percentages, using the credential Claude Code already holds locally, and asks the ccclub API for your rank. Where the payload and the cache disagree inside the same window, the higher percentage is shown, since usage within a window only climbs. Whether your plan has a five-hour window at all is decided the same way: a payload that carries the weekly window without the five-hour one settles it, and before a session's first turn the last answer from the usage endpoint does. The render path opens those files, formats a line and exits.</p>

      <p>Sync runs often enough for that to work without anyone thinking about it. <code>ccclub init</code> installs Claude Code hooks that fire when a turn stops and when a session ends, and on macOS a LaunchAgent that syncs every five minutes on top of them. On Linux and Windows there is no such agent: the hooks are the whole of the schedule, so the cache is as fresh as your last turn. Either way, while you are actually using Claude Code it is rarely more than a few minutes old.</p>

      <h2>What a slept-through night does to it</h2>

      <p>Both triggers stop while the machine is asleep — a hook needs a turn to end, and the periodic agent is suppressed outright. Measured on one laptop, that meant effective gaps of about forty minutes in ordinary use and eight hours across a night, and the old result was a limits segment that vanished for hours the next morning with nothing to explain why.</p>

      <p>Two changes fixed it, both visible in the line. A reading older than three hours still renders, dimmed and with a trailing tilde: plainly not live, still better than a gap. Past twelve hours it is dropped, because by then the window it describes has emptied and refilled and the figure would be false rather than merely old. And the statusline now kicks off a background sync when it sees the cache has aged — after the line is already on stdout, never before, and no more than once every five minutes however those syncs turn out. A machine that slept heals itself within a turn or two of waking.</p>

      <h2>What it never does</h2>

      <p>The render path makes no network request. None: it reads stdin and four small JSON files, and every one of those reads is wrapped so that a missing or corrupt file drops one segment instead of failing. Both the payload and the caches are treated as untrusted input, since the line is printed raw into a terminal between escape codes — text from either is stripped to printable ASCII and length-bounded before it is used, and the dashboard URL behind the rank hyperlink has to match a strict pattern or the link is dropped and the text printed plain.</p>

      <p>It also does not alert, predict, or notify. There is no burn-rate projection and no "you will run out at 4pm" — just a percentage that changes colour. If you want prediction, run a monitor built for it; this is a readout, and it is honest about being one.</p>

      <h2>If you already have a statusline</h2>

      <p>Claude Code has one <code>statusLine</code> slot, so two tools cannot both own it. ccclub resolves that in the only direction that cannot lose someone's work: if the configured command is not exactly <code>ccclub-statusline</code>, ccclub treats it as yours and refuses to touch it. <code>ccclub statusline on</code> declines with a message telling you to remove the existing one first; the automatic enable never fires at all; and uninstalling only ever removes a command that is byte-for-byte ours. Even a pipeline that mentions ccclub by name — piping our output into your own filter, say — counts as yours under that rule, which is the conservative reading and the right one.</p>

      <p>If you would rather build your own, Claude Code's own payload already carries <code>rate_limits.seven_day</code> for subscription accounts, and <code>rate_limits.five_hour</code> on plans that still have that window, with a percentage and a reset timestamp each, and its <a href="https://code.claude.com/docs/en/statusline" rel="noopener">status line documentation</a> (read 2026-12-25) has worked examples. ccclub's version exists because it also knows your rank, and because the limit figures it shows are fetched independently rather than waiting on the first API response of a session.</p>
    `,
    faq: [
      {
        q: "How do I enable the ccclub statusline in Claude Code?",
        a: "Run ccclub statusline on. It points Claude Code's statusLine setting at the ccclub-statusline binary, which npm installs alongside the CLI, so ccclub has to be installed globally. Open a new Claude Code session to see it.",
      },
      {
        q: "Will it overwrite my existing Claude Code status line?",
        a: "No. If the configured command is anything other than ccclub-statusline exactly, ccclub treats the slot as yours: it refuses to install over it, never enables itself automatically, and only ever removes a command that is exactly its own.",
      },
      {
        q: "Does the statusline slow down Claude Code or call the network?",
        a: "The render path makes no network request. It reads the JSON payload on stdin plus four small cache files under ~/.ccclub/ and prints one line. The percentages are fetched separately by ccclub sync, which the Claude Code session hooks already run — and on macOS a LaunchAgent runs it every five minutes as well.",
      },
      {
        q: "Why are my limit percentages dim with a tilde after them?",
        a: "That marks a reading older than three hours — usually a laptop that slept through the background syncs. The numbers still render because a stale figure beats a blank space, but they are visibly not live. Past twelve hours they are dropped entirely, and the statusline starts a background sync to refresh them.",
      },
      {
        q: "Why does the statusline show no limits at all?",
        a: "Either no usable reading exists yet or the machine cannot produce one. The percentages come from Anthropic's usage endpoint via the credential Claude Code stores in the macOS Keychain, so they are macOS-only and Claude-only, and an expired credential or a never-run sync leaves the segment out rather than showing a zero.",
      },
      {
        q: "Why did the 5h figure disappear from my statusline?",
        a: "Your account no longer has a five-hour limit. Verified accounts on Ultra (formerly Max 20x) do not have one, and ccclub leaves the 5h figure out for them instead of showing 0%. The 7d figure and any model-scoped weekly limit still show. If yours prints 5h: 0% instead, the copy you have installed is an old one; update with npm i -g ccclub.",
      },
    ],
  },
  {
    slug: "codex-usage",
    metaTitle: "Codex Usage: Check Limits, Dashboard, Tokens and Cost",
    h1: "How to check Codex usage and limits",
    description:
      "Check Codex usage with /status or the usage dashboard, see which limits each ChatGPT plan has, and read tokens and API-equivalent cost from local logs.",
    datePublished: "2026-07-07",
    dateModified: "2026-12-25",
    body: `
      <p>To check your Codex usage, type <code>/status</code> in the Codex CLI, or open the usage dashboard at <a href="https://chatgpt.com/codex/settings/usage" rel="noopener">chatgpt.com/codex/settings/usage</a>, which shows your current limits and when they reset. Plus and Business Standard have a five-hour limit and a weekly limit; Pro and Business Premium have a weekly limit only. For tokens per day and what they would cost at API prices, read the session logs on your own machine with a tool such as ccusage or ccclub.</p>

      <p>OpenAI's side of this page was checked against its documentation on 2026-12-25; the sources are at the end.</p>

      <h2>Where Codex shows your usage</h2>

      <div class="table-scroll">
      <table>
        <thead><tr><th>Where</th><th>What it tells you</th></tr></thead>
        <tbody>
          <tr><td><code>/status</code> in the CLI</td><td>Remaining limits, plus the active model, token usage and context left in this session</td></tr>
          <tr><td><code>/usage</code> in the CLI</td><td>Token activity for your ChatGPT account: <code>/usage daily</code>, <code>weekly</code> or <code>cumulative</code>. Also where you redeem an earned limit reset</td></tr>
          <tr><td><code>/statusline</code> in the CLI</td><td>Adds rate limits or token counters to the footer, so you do not have to ask</td></tr>
          <tr><td><a href="https://chatgpt.com/codex/settings/usage" rel="noopener">Codex usage dashboard</a></td><td>Current limits and reset times</td></tr>
          <tr><td>Settings → Usage in ChatGPT</td><td>The allowance ChatGPT and Codex share, its reset times and, on Plus and Pro, your credit balance</td></tr>
        </tbody>
      </table>
      </div>

      <p>If you sign in to Codex with an API key, none of those limits apply. That usage is billed per token at API prices, separately from any ChatGPT plan.</p>

      <h2>Codex limits by plan</h2>

      <div class="table-scroll">
      <table>
        <thead><tr><th>Plan</th><th>Limits</th><th>When you run out</th></tr></thead>
        <tbody>
          <tr><td>Plus</td><td>Five-hour and weekly</td><td>Wait, or use personal credits</td></tr>
          <tr><td>Pro ($100, $200 or $500)</td><td>Weekly</td><td>Wait, or use personal credits</td></tr>
          <tr><td>Business Standard</td><td>Five-hour and weekly</td><td>Workspace credits, within your spending limit</td></tr>
          <tr><td>Business Premium</td><td>Weekly</td><td>Workspace credits, within your spending limit</td></tr>
          <tr><td>Enterprise and Edu</td><td>None fixed with flexible pricing; otherwise the same as Plus for most features</td><td>With flexible pricing, usage scales with credits</td></tr>
        </tbody>
      </table>
      </div>

      <p>Where there are two limits, you need something left in both: a five-hour reset does not refill the weekly allowance. OpenAI does not promise a number of messages. It publishes estimates per model for Plus and Business Standard, and the ranges are wide, such as 17 to 180 local messages per five hours on GPT-6.2 Sol, because the size of the task, the context and the reasoning effort all count.</p>

      <h2>ChatGPT and Codex now share one allowance</h2>

      <p>On 14 December 2026 OpenAI began putting ChatGPT and Codex on a single allowance for Plus, Pro and Business. It is a rollout, so an account that has not received it yet still has separate limits. Higher reasoning, advanced models, Voice and image generation in ChatGPT all draw on the same allowance as Codex. Text chats on Instant do not, and they keep working after you reach the limit. If your Codex allowance is falling faster than your coding explains, look at what you did in ChatGPT that week.</p>

      <h2>Making the allowance last</h2>

      <ul>
        <li><strong>Check the speed setting.</strong> Fast mode uses included allowance at 2 to 2.5 times the standard rate, and Ultrafast at 6 to 8 times, depending on the model.</li>
        <li><strong>Use a smaller model for routine work.</strong> <code>/model</code> switches it.</li>
        <li><strong>Send less context.</strong> Long sessions, a large <code>AGENTS.md</code> and unused MCP servers all add tokens to every message.</li>
        <li><strong>Know what happens at the limit.</strong> On Plus and Pro, Codex can go on automatically with credits you already hold. You pay for new ones only if you buy them or have turned on automatic reload.</li>
      </ul>

      <h2>Token counts are in your local logs</h2>

      <p>Codex writes every session on your machine to a <code>rollout-*.jsonl</code> file under <code>~/.codex/sessions/</code>, and moves it to <code>~/.codex/archived_sessions/</code> when you archive it. (If you set <code>CODEX_HOME</code>, look there.) Its <code>token_count</code> events record input, cached input, output and reasoning tokens. Three things make those files easy to misread:</p>

      <ul>
        <li><strong>Old sessions are compressed.</strong> Codex turns rollouts it has finished with into <code>.jsonl.zst</code>. A script that looks only for <code>*.jsonl</code> misses them, and on a long-used machine they can be most of your history.</li>
        <li><strong>One conversation can span several files.</strong> A long thread continues in further rollouts, and all of them count.</li>
        <li><strong>Forks and subagents copy history.</strong> Their files can begin with the parent's events, so adding up every file counts the same tokens twice.</li>
      </ul>

      <p>ccusage and ccclub both handle all three. The files cover only this machine: cloud tasks and your other computers are not in them, so a local total need not match the account figures in <code>/usage</code>.</p>

      <h2>What your Codex usage would cost at API prices</h2>

      <p>The logs contain tokens but no dollar amounts, so every tool that shows one has calculated it: uncached input, cached input and output, each at the model's public API price, multiplied by the published rate if the request ran on a faster tier. Reasoning tokens are already part of the output count. On a ChatGPT plan the result is neither your bill nor your credit balance. It is good for comparing weeks, models or people.</p>

      <h2>ccusage or ccclub?</h2>

      <p><strong>For your own numbers, use <a href="https://ccusage.com/guide/codex/" rel="noopener">ccusage</a>.</strong> It breaks usage down by day, week, month, session and model, and nothing from your logs leaves the machine:</p>

      <pre><code>npx ccusage@latest codex daily
npx ccusage@latest codex session</code></pre>

      <p><strong>To compare with other people, use <a href="/">ccclub</a>.</strong> This is our project. It follows ccusage's rules for counting Codex, then puts a group on one leaderboard with tokens, estimated cost and turns, next to Claude Code and the other agents its members use:</p>

      <pre><code>npx ccclub init</code></pre>

      <p>It uploads totals per 30-minute block, never prompts, code or file paths, and needs no account. It has no per-session report, which is one more reason to keep ccusage around. On macOS it syncs every five minutes. Elsewhere it syncs from Claude Code's hooks, so on a machine that runs only Codex, run <code>ccclub sync</code> yourself. The <a href="/ccusage-vs-ccclub">full comparison</a> goes further.</p>

      <h2>Sources</h2>

      <ol>
        <li>Limits by plan, message estimates, speed multipliers: <a href="https://learn.chatgpt.com/docs/pricing" rel="noopener">Codex pricing</a> and the <a href="https://help.openai.com/en/articles/12642688" rel="noopener">rate card for Plus, Pro and Business</a>.</li>
        <li>Shared allowance: <a href="https://help.openai.com/en/articles/20001625" rel="noopener">ChatGPT and Codex shared usage limits</a> and the <a href="https://help.openai.com/en/articles/6825453-chatgpt-release-notes" rel="noopener">release notes</a> of 14 December 2026.</li>
        <li>Commands: <a href="https://learn.chatgpt.com/docs/developer-commands?surface=cli" rel="noopener">Codex CLI reference</a>.</li>
        <li>Log format: ccusage's <a href="https://ccusage.com/guide/codex/" rel="noopener">Codex guide</a> and ccclub's <a href="https://github.com/mazzzystar/ccclub/blob/main/packages/cli/src/sources/codex.ts" rel="noopener">Codex reader</a>.</li>
      </ol>
    `,
    faq: [
      {
        q: "How do I check my Codex usage?",
        a: "Type /status in the Codex CLI, or open chatgpt.com/codex/settings/usage for your limits and reset times. /usage in the CLI shows your account's token activity by day, by week or in total. For tokens and estimated cost per day, run npx ccusage@latest codex daily, which reads your local session logs.",
      },
      {
        q: "Does Codex have a 5-hour limit?",
        a: "On Plus and Business Standard, yes, alongside a weekly limit. Pro and Business Premium have only the weekly limit. You need usage left in every limit your plan has, and a five-hour reset does not refill the weekly one.",
      },
      {
        q: "Do ChatGPT and Codex share the same usage limit?",
        a: "On Plus, Pro and Business, yes. OpenAI began rolling the shared allowance out on 14 December 2026, so an account that has not received it yet still has separate limits. Text chats on Instant do not count toward it.",
      },
      {
        q: "Where does Codex store its usage logs?",
        a: "In rollout files under ~/.codex/sessions/ and ~/.codex/archived_sessions/, or under CODEX_HOME if you set it. Recent ones are .jsonl; older ones are compressed to .jsonl.zst. They hold token counts and model names, but no cost.",
      },
      {
        q: "Why does my local token total differ from what Codex reports?",
        a: "Local logs cover one machine. Cloud tasks and other computers are missing from them, while /usage reports token activity for your account. A script can also be wrong in either direction if it skips compressed .jsonl.zst files or counts the history that forks and subagents copy from their parent.",
      },
      {
        q: "Can I track Codex and Claude Code usage together?",
        a: "Yes. ccusage reports both on your own machine. ccclub puts both on one shared leaderboard, along with OpenCode, Amp, Grok, Pi, Gemini CLI, Antigravity and opt-in Cursor, and shows each member's agent mix.",
      },
    ],
  },
  {
    slug: "ccusage-vs-ccclub",
    metaTitle: "ccusage vs ccclub: a ccusage alternative for teams",
    h1: "ccusage vs ccclub",
    description:
      "ccusage reports your own local usage; ccclub is the ccusage alternative for a shared board — friends or a team ranked on one leaderboard, auto-synced.",
    datePublished: "2026-07-07",
    dateModified: "2026-12-25",
    body: `
      <p>Short answer: they solve different problems, and plenty of people use both. <a href="https://ccusage.com" rel="noopener">ccusage</a> answers "what did <em>I</em> use?"; <a href="/">ccclub</a> answers "how does our <em>group</em> compare?". Disclosure up front: ccclub is our project — we'll try to be even-handed anyway.</p>

      <h2>What each tool does</h2>

      <p><strong>ccusage</strong> is a reporting CLI. It reads local coding-agent data and prints tables — daily, weekly, monthly, per-session, or Claude Code's 5-hour billing windows — with costs in USD. Its README lists 20 sources, from Claude Code and Codex through Gemini CLI, GitHub Copilot CLI, and Goose. Nothing in that README describes uploading your usage anywhere. It documents two kinds of network access: fetching model prices and, in official releases, an anonymous ping sent at most once a day with the version, operating system and command name but nothing from your logs. <code>--offline</code> skips both, and <code>ccusage telemetry disable</code> turns the ping off for good. It has become the de-facto standard for personal usage reports.</p>

      <p><strong>ccclub</strong> is a shared leaderboard. Everyone in a group runs <code>npx ccclub init</code> or <code>join CODE</code>; after that, usage syncs automatically (a session-end hook for Claude Code, background sync for Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, and Antigravity, and for Cursor once you enable it) and the group sees one ranking — in the terminal via <code>ccclub</code> or on a live web dashboard. From your logs it uploads aggregated summaries only: token counts, estimated cost, model names, turn counts, in 30-minute blocks. No prompts, code, or file paths; <code>ccclub show-data</code> prints them. From versions after 0.10.0, each request also names the ccclub version, operating system, Node.js major version and command.</p>

      <h2>Side by side</h2>

      <div class="table-scroll">
      <table>
        <thead><tr><th></th><th>ccusage</th><th>ccclub</th></tr></thead>
        <tbody>
          <tr><td>Core question</td><td>What did I use?</td><td>How does our group compare?</td></tr>
          <tr><td>Usage leaves your machine</td><td>No upload documented (an anonymous daily ping, which you can turn off)</td><td>Numeric summaries, plus the CLI version, operating system and command</td></tr>
          <tr><td>Account required</td><td>No</td><td>No (6-letter invite code)</td></tr>
          <tr><td>Report granularity</td><td>Daily / weekly / monthly / session / 5-hour blocks</td><td>Today / yesterday / 7d / 30d / all-time</td></tr>
          <tr><td>Web dashboard</td><td>No (terminal tables, plus statuslines for Claude Code and Codex that its README marks beta and experimental)</td><td>Yes, live per group</td></tr>
          <tr><td>Auto-sync</td><td>n/a (run on demand)</td><td>Yes (hook + background)</td></tr>
          <tr><td>Agent coverage</td><td>20 sources listed in its README</td><td>Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, Antigravity, Cursor</td></tr>
          <tr><td>License</td><td>MIT</td><td>MIT</td></tr>
        </tbody>
      </table>
      </div>

      <h2>Pick ccusage if…</h2>
      <ul>
        <li>You want reports for yourself and nobody else needs to see them.</li>
        <li>You need coverage for an agent ccclub doesn't support yet — its source list is the longer one.</li>
        <li>You want fine-grained analysis: per-session reports, 5-hour blocks, or Claude Code grouped by project with <code>--instances</code>.</li>
      </ul>

      <h2>Pick ccclub if…</h2>
      <ul>
        <li>You and friends or teammates want one leaderboard that stays current without anyone manually running reports.</li>
        <li>You want a shareable live dashboard (each group gets <code>ccclub.dev/g/CODE</code>).</li>
        <li>You're curious how your usage ranks more broadly — there's an opt-in <a href="/g/global">global board</a>.</li>
      </ul>

      <h2>Or use both</h2>

      <p>They read the same local logs and don't conflict. A common setup: ccusage for detailed personal analysis, ccclub for the group scoreboard. If you're deciding among leaderboard tools specifically, see the <a href="/claude-code-leaderboards">leaderboard comparison</a>.</p>

      <h2>Methodology</h2>

      <p>ccclub publishes this comparison; treat it as our argument, not a neutral review. Every claim about ccusage on this page was read from its own README and documentation site on 2026-12-25 — its source list, report granularity, pricing, telemetry and offline behaviour, project grouping, and license. Where the README does not say something, this page does not claim it: it documents no upload of your usage, so that is how the table words it, rather than asserting on ccusage's behalf that nothing is ever sent.</p>

      <p>The ccclub side is read from our own source: what the CLI collects, what the sync payload contains, and what the leaderboard computes. The boundaries are listed in machine-readable form at <a href="/llms.txt">llms.txt</a>.</p>

      <h2>Sources</h2>

      <ol>
        <li>ccusage README — <a href="https://github.com/ccusage/ccusage/blob/main/apps/ccusage/README.md" rel="noopener">github.com/ccusage/ccusage</a> (read 2026-12-25). The older <code>github.com/ryoppippi/ccusage</code> URL redirects here.</li>
        <li>ccusage documentation — <a href="https://ccusage.com" rel="noopener">ccusage.com</a>, including its <a href="https://ccusage.com/guide/telemetry" rel="noopener">telemetry page</a>.</li>
        <li>ccclub source and README — <a href="https://github.com/mazzzystar/ccclub" rel="noopener">github.com/mazzzystar/ccclub</a> (MIT).</li>
        <li>ccclub boundaries, machine-readable — <a href="/llms.txt">ccclub.dev/llms.txt</a> and <a href="/llms-full.txt">ccclub.dev/llms-full.txt</a>.</li>
      </ol>
    `,
    faq: [
      {
        q: "Is ccclub a replacement for ccusage?",
        a: "No. ccusage is a local reporting tool for your own usage; ccclub is a shared leaderboard for a group. They read the same local logs and many people use both.",
      },
      {
        q: "Does ccclub upload more data than ccusage?",
        a: "Yes. ccusage documents no upload of your usage — it reads local data and prints reports, and its once-a-day ping carries nothing from your logs. ccclub uploads aggregated numeric summaries (tokens, estimated cost, model names, turn counts in 30-minute blocks) so the group board can update — never prompts, code, or file paths. Run ccclub show-data to see them. From versions after 0.10.0 its requests also carry the CLI version, operating system, Node.js major version and command.",
      },
      {
        q: "Which supports more coding agents?",
        a: "ccusage covers more: its README lists 20 sources. ccclub currently supports Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, Antigravity, and Cursor — the ones it can sync into a shared leaderboard.",
      },
      {
        q: "Can I use ccclub just for myself?",
        a: "Yes — a group of one works, and the all-time view makes it a simple personal history. But if you never want a shared board, ccusage alone is the simpler tool.",
      },
    ],
  },
  {
    slug: "claude-code-leaderboards",
    metaTitle: "Claude Code Leaderboard: public boards vs private groups",
    h1: "Claude Code leaderboards, compared",
    description:
      "Which Claude Code leaderboard is public and which stays private to friends or teammates: viberank, ccgather, whoburnedmore, ccclub and others, compared.",
    datePublished: "2026-07-07",
    dateModified: "2026-12-25",
    body: `
      <p>For a public Claude Code leaderboard, use viberank, which ranks GitHub-verified developers every week, or ccgather, which ranks worldwide and by country. For a private board among people you know, use ccclub, which needs no account; viberank and whoburnedmore also offer private groups to people who sign in. The figures on all of them are token counts and estimated API cost, not what anyone was billed.</p>

      <p>Disclosure: <a href="/">ccclub</a> is our project. What we say about the others was read from their own sites and package documentation on 2026-12-25.</p>

      <h2>Public leaderboards</h2>

      <p><strong><a href="https://www.viberank.app" rel="noopener">viberank</a> is a weekly public league that starts again every Monday.</strong> You submit with <code>npx viberank-cli</code>, and its daily autosubmit or Claude Code plugin keeps you current. It reads whatever ccusage reads, including Codex, Gemini CLI and Copilot CLI. The main board takes only GitHub-verified people under a usage ceiling; heavier accounts and unverified entries are listed separately. There is an all-time board too.</p>

      <p><strong><a href="https://ccgather.com" rel="noopener">ccgather</a> is an open-source leaderboard for Claude Code alone, worldwide and by country.</strong> You sign in with GitHub and run <code>npx ccgather</code>, by hand or once a day on a schedule. It adds levels, badges, a monthly race and an activity heatmap.</p>

      <p><strong><a href="https://whoburnedmore.com" rel="noopener">whoburnedmore</a> is a public board with the longest agent list here: it names 51 sources.</strong> You sign in on the first run of <code>npx whoburnedmore</code>. It ranks by day, week and all time, and has private boards for friends and for organisations.</p>

      <p><strong><a href="https://straude.com" rel="noopener">Straude</a> treats usage like a training log, with streaks, a feed and a leaderboard.</strong> It needs an account, reads its agents through ccusage and can sync daily. Teams can open a private workspace, which is a weekly report rather than a ranking.</p>

      <p><strong><a href="https://clawdboard.ai" rel="noopener">clawdboard</a> is a public board for individuals and for teams.</strong> You sign in with GitHub, and a Claude Code hook syncs in the background every four hours. Its package lists 11 tools, among them Claude Code, Codex, OpenCode, Cursor and Gemini CLI.</p>

      <p><strong><a href="https://www.claudeusage.com" rel="noopener">claudeusage</a> gives Claude Code users a profile, public or private, and a public leaderboard.</strong> You sign in with Google or GitHub. Its setup guide says new uploads need an active trial or plan.</p>

      <h2>Private leaderboards</h2>

      <p><strong>ccclub is a private leaderboard for a group of friends or a small team, with no account to create.</strong> One person runs <code>npx ccclub init</code> and shares the six-letter code it prints; the others run <code>npx ccclub join CODE</code>. After that the board updates by itself. It counts nine agents: Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, Antigravity and, if you switch it on, Cursor. Each group gets a live web page, and there is an opt-in <a href="/g/global">global board</a>. From your logs, only numeric summaries are uploaded. One limit to know about: the code is the only lock, so anyone who has it can read the board.</p>

      <p><strong>viberank's <a href="https://www.viberank.app/leagues" rel="noopener">friend leagues</a> and whoburnedmore's <a href="https://whoburnedmore.com/friends" rel="noopener">friends boards</a> are the alternatives.</strong> Both ask every member to sign in, which means names are tied to an account, and both suit a group that already competes on the public board. A viberank league holds up to 100 people; its page can be viewed by anyone, and the code controls who joins.</p>

      <h2>Side by side</h2>

      <div class="table-scroll">
      <table>
        <thead><tr><th></th><th>Main board</th><th>Private group</th><th>Sign-in</th><th>Automatic sync</th><th>Agents</th></tr></thead>
        <tbody>
          <tr><td>viberank</td><td>Public, weekly</td><td>Yes, leagues</td><td>GitHub, to be ranked</td><td>Optional</td><td>All that ccusage reads</td></tr>
          <tr><td>ccgather</td><td>Public, global and by country</td><td>None listed</td><td>GitHub</td><td>Optional, daily</td><td>Claude Code</td></tr>
          <tr><td>whoburnedmore</td><td>Public</td><td>Yes, friends and organisations</td><td>Required</td><td>Yes</td><td>51 sources listed</td></tr>
          <tr><td>Straude</td><td>Public</td><td>Team workspace, not ranked</td><td>Required</td><td>Optional, daily</td><td>18, through ccusage</td></tr>
          <tr><td>clawdboard</td><td>Public, people and teams</td><td>None listed</td><td>GitHub</td><td>Every 4 hours</td><td>11 listed</td></tr>
          <tr><td>claudeusage</td><td>Public</td><td>Private profile only</td><td>Google or GitHub</td><td>Optional</td><td>Claude Code</td></tr>
          <tr><td>ccclub</td><td>Private group</td><td>Yes</td><td>None</td><td>Yes</td><td>9, Cursor opt-in</td></tr>
        </tbody>
      </table>
      </div>

      <p>Three sites that earlier versions of this page listed were gone when we checked: the registration of clawd.gg has expired, ccleaderboard.com no longer resolves, and tokenleaders.fun did not complete a secure connection.</p>

      <h2>How to choose</h2>

      <ul>
        <li><strong>You want a large public field.</strong> viberank or ccgather.</li>
        <li><strong>You want to compare with specific people and skip the sign-ups.</strong> ccclub.</li>
        <li><strong>You use an agent that few tools read.</strong> whoburnedmore, which has the widest list.</li>
        <li><strong>You do not want a leaderboard at all.</strong> See <a href="/how-to-check-claude-code-usage">how to check Claude Code usage</a>, or use <a href="https://ccusage.com" rel="noopener">ccusage</a>.</li>
      </ul>

      <p>One caveat applies to every board, ours included: token counts measure activity, not productivity, and they come from logs on the member's own machine, which can be edited. Treat them as a game.</p>
    `,
    faq: [
      {
        q: "What's the difference between viberank and ccclub?",
        a: "viberank is a public weekly league: you verify with GitHub and are ranked against everyone, with private leagues as an extra. ccclub starts from the private group: friends join with an invite code, nobody creates an account, and the public global board is opt-in.",
      },
      {
        q: "Do these leaderboards see my code or prompts?",
        a: "Each one listed here says it uploads usage totals and not prompts or code. ccclub sends tokens, estimated cost, model names and turn counts, which you can inspect first with ccclub show-data. The extra details differ, such as device names or tool names, so read a board's privacy notes before you join.",
      },
      {
        q: "Which leaderboard supports agents other than Claude Code?",
        a: "Most of them. ccclub counts nine agents, including Codex, Gemini CLI and opt-in Cursor, and shows each member's mix. viberank and Straude read agents through ccusage, clawdboard lists 11 tools, and whoburnedmore 51 sources. ccgather and claudeusage cover Claude Code only.",
      },
      {
        q: "Is a token leaderboard a good measure of productivity?",
        a: "No — it measures activity and spend, not output quality. These tools (ccclub included) are best treated as curiosity and friendly competition, not performance metrics.",
      },
    ],
  },
];

export function getGuide(slug: string): GuidePage | undefined {
  return GUIDE_PAGES.find((g) => g.slug === slug);
}

// ── Routes ───────────────────────────────────────────────────

app.get("/guides", cacheStaticHTML(), (c) => c.html(guidesIndexHTML()));

for (const page of GUIDE_PAGES) {
  app.get(`/${page.slug}`, cacheStaticHTML(), (c) => c.html(guideHTML(page)));
}

// ── Rendering ────────────────────────────────────────────────

const GUIDE_EXTRA_CSS = `
    .breadcrumb { color: var(--faint); font-size: 13px; padding-top: 32px; }
    .breadcrumb a { color: var(--muted); }
    .faq h2 { margin-top: 48px; }
    .faq h3 { font-size: 16px; font-weight: 600; color: var(--title); margin: 24px 0 8px; }
    .updated { color: var(--faint); font-size: 13px; margin-top: 40px; }
`;

function headCommon(opts: { title: string; description: string; canonical: string }) {
  return html`
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${opts.title}</title>
  <meta name="description" content="${opts.description}" />
  <meta name="theme-color" content="#1a1816" />
  <link rel="canonical" href="${opts.canonical}" />
  <link rel="alternate" type="application/rss+xml" title="ccclub blog" href="https://ccclub.dev/rss.xml" />
  <link rel="alternate" type="text/plain" href="https://ccclub.dev/llms.txt" />
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🏆</text></svg>" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />

  <meta property="og:type" content="article" />
  <meta property="og:url" content="${opts.canonical}" />
  <meta property="og:site_name" content="ccclub" />
  <meta property="og:title" content="${opts.title}" />
  <meta property="og:description" content="${opts.description}" />
  <meta property="og:image" content="https://ccclub.dev/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${opts.title}" />
  <meta name="twitter:description" content="${opts.description}" />
  <meta name="twitter:image" content="https://ccclub.dev/og.png" />

  <script async src="https://www.googletagmanager.com/gtag/js?id=G-RG2RD9V66M"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', 'G-RG2RD9V66M');
  </script>
`;
}

const BRAND = html`
    <a href="/" class="brand">
      <img src="https://raw.githubusercontent.com/mazzzystar/ccclub/main/assets/icon.png" alt="ccclub" width="28" height="28" />
      <span>ccclub</span>
    </a>
`;

const FOOTER = html`
    <div class="footer">
      <a href="/">← Home</a>
      &nbsp;·&nbsp;
      <a href="/guides">Guides</a>
      &nbsp;·&nbsp;
      <a href="/blog">Blog</a>
      &nbsp;·&nbsp;
      <a href="https://github.com/mazzzystar/ccclub">GitHub</a>
      &nbsp;·&nbsp;
      <a href="https://discord.gg/6QbGWJUVHq">Discord</a>
    </div>
`;

function guideJsonLd(page: GuidePage): string {
  const url = `https://ccclub.dev/${page.slug}`;
  const article = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: page.h1,
    description: page.description,
    url,
    datePublished: page.datePublished,
    dateModified: page.dateModified,
    author: { "@type": "Person", name: "Ke Fang", url: "https://github.com/mazzzystar" },
    publisher: { "@type": "Organization", name: "ccclub", url: "https://ccclub.dev" },
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
  };
  const faq = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: page.faq.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
  const breadcrumb = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "ccclub", item: "https://ccclub.dev/" },
      { "@type": "ListItem", position: 2, name: "Guides", item: "https://ccclub.dev/guides" },
      { "@type": "ListItem", position: 3, name: page.h1, item: url },
    ],
  };
  return [article, faq, breadcrumb]
    .map((o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`)
    .join("\n  ");
}

function guideHTML(page: GuidePage) {
  const url = `https://ccclub.dev/${page.slug}`;
  const others = GUIDE_PAGES.filter((g) => g.slug !== page.slug);
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  ${headCommon({ title: page.metaTitle, description: page.description, canonical: url })}
  ${raw(guideJsonLd(page))}
  <style>${raw(BLOG_CSS + GUIDE_EXTRA_CSS)}</style>
</head>
<body>
  <div class="wrap">
    ${BRAND}
    <div class="breadcrumb"><a href="/">Home</a> › <a href="/guides">Guides</a></div>

    <article class="post">
      <h1>${page.h1}</h1>
      ${raw(page.body)}

      <div class="faq">
        <h2>FAQ</h2>
        ${page.faq.map((f) => html`<h3>${f.q}</h3><p>${f.a}</p>`)}
      </div>

      <p class="updated">Last updated ${page.dateModified}. Corrections welcome on <a href="https://github.com/mazzzystar/ccclub">GitHub</a>.</p>

      <div class="related">
        <h2>More guides</h2>
        <ul>
          ${others.map((g) => html`<li><a href="/${g.slug}">${g.h1}</a></li>`)}
          <li><a href="/g/global">Global leaderboard</a></li>
        </ul>
      </div>
    </article>

    ${FOOTER}
  </div>
</body>
</html>`;
}

function guidesIndexHTML() {
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "ccclub guides",
    url: "https://ccclub.dev/guides",
    itemListElement: GUIDE_PAGES.map((g, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: g.h1,
      url: `https://ccclub.dev/${g.slug}`,
    })),
  };
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  ${headCommon({
    title: "Guides: Claude Code Usage, Limits, Codex, and Leaderboards",
    description:
      "Guides to checking Claude Code usage, how the 5-hour and weekly limits work, tracking Codex, ccusage vs ccclub, and comparing leaderboards.",
    canonical: "https://ccclub.dev/guides",
  })}
  <script type="application/ld+json">${raw(JSON.stringify(jsonLd))}</script>
  <style>${raw(BLOG_CSS + GUIDE_EXTRA_CSS)}</style>
</head>
<body>
  <div class="wrap">
    ${BRAND}
    <div class="post-list">
      <h1>Guides</h1>
      <p class="intro">Practical notes on tracking coding-agent usage — no fluff, dated, kept current.</p>
      ${GUIDE_PAGES.map(
        (g) => html`
      <div class="post-item">
        <h2><a href="/${g.slug}">${g.h1}</a></h2>
        <p>${g.description}</p>
      </div>`,
      )}
    </div>
    ${FOOTER}
  </div>
</body>
</html>`;
}

export { app as guidesRoute };
