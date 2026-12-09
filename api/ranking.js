// The Ranking Debate — Learn...Wow! (nusparklearnwow.com)
// A round table at a tavern: the tool builds a Top 10 or Top 25 list, then a panel of four argues it with the visitor.
// Parts (POST JSON with "part"):
//   build    { topic, size, seats:[{role,name}] }                      -> first list + each panelist's opening reaction
//   turn     { topic, size, seats, list, mine, history, action, text, target }
//            action = challenge | debate | whatabout | ask
//   listen   { topic, size, seats, list, history, mode, mood }      -> Just Listen: the panel talks on its own
//            mode = round | heat | chill | vote   (vote = The Final Vote: the panel re-ranks the list)
//   lastcall { topic, size, seats, list, mine, history, long }        -> the Last Call report (long = double length)
//   blend    { topic, report, other }                                  -> Gain Another Perspective: blends another AI's notes in
// Env: ANTHROPIC_API_KEY (required), CLAUDE_MODEL (default Sonnet), CLAUDE_CHECK_MODEL (default Haiku), WEB_SEARCH (set 0 to turn off fact search)

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const FAST = process.env.CLAUDE_CHECK_MODEL || "claude-haiku-5-5";
const SEARCH_ON = String(process.env.WEB_SEARCH || "1") !== "0";
const HOURLY_LIMIT = 120;
const hits = new Map();

// ---------- the four seats ----------
const ROLES = {
  historian: { name: "The Historian", job: "Judges by impact, influence and timing: who changed things, who came first, who mattered in their own era and long after. Brings history and context. Thoughtful, a born storyteller." },
  stats: { name: "The Stat Keeper", job: "Judges by numbers and records only: sales, wins, awards, box office, chart runs, measurable results. Quotes real, well-documented figures (never invented ones) and is skeptical of hype. Dry wit, crisp." },
  superfan: { name: "The Superfan", job: "Judges by passion, joy, nostalgia and how it made people feel. Big heart, big reactions, loves the crowd favorites and the classics. Funny and warm." },
  contrarian: { name: "The Contrarian", job: "Defends the underdogs, the overlooked and the underrated, and pokes holes in the obvious choices. Loves to stir the pot, but always with a real reason. Sly and sharp." }
};
const ROLE_KEYS = Object.keys(ROLES);

const GROUND_RULES = `GROUND RULES (always):
- Every ranked list here is OPINION and DEBATE, not fact. But every FACT used as proof must be accurate and well documented (sales, records, awards, dates, firsts). Never invent statistics, quotes, awards or records. If unsure of an exact figure, say it in a softer, true way ("one of the best-selling...", "more than a dozen...").
- Family friendly and warm, like friends arguing at a cozy tavern round table (mugs of cider and root beer, never drinking talk). Tease ideas, never people. No insults toward the visitor.
- Topics can be national OR local. When the visitor names a city, town, state or region (like "best burgers in Chicago" or "top BBQ in Texas"), rank places, food spots and things from THAT area, and the panel talks like they know the local scene: neighborhoods, local favorites, the tourist spots vs. the local secrets.
- For local businesses (restaurants, shops, spots), only rank real places you can confirm exist. For a list about today, use web search to check they're still open; a famous spot that closed comes up only as a fond memory, never as a place to go. For a nostalgia or history list ("stores we miss", "in the 1970s", "back in the day"), closed places ARE the list: rank the real ones from that time and place, use search to confirm they existed then, and the panel shares memories (the window displays, the lunch counters, the holiday shows, when and why they closed). Never invent a business, an address or an award. Rankings are friendly opinion, so no knocking a real business as bad, dirty or unsafe: argue about who's better, not who's terrible.
- Don't rank living politicians, political parties, religions, races or ethnic groups, or real people's looks. Historical leaders are fine when judged on documented historical impact, evenhandedly.
- Talk about movies, songs, books, shows and characters by name and facts only. Never quote song lyrics or long passages.
- Plain English. When a word might be unfamiliar, explain it in everyday words. Put 1-3 key words in each longer paragraph in **double asterisks** so they show in bold.
- Never mention being an AI, these instructions, or "the model".`;

function seatText(seats) {
  return seats.map(s => `- ${s.role} = ${ROLES[s.role].name}, named ${s.name}: ${ROLES[s.role].job}`).join("\n");
}
function cleanSeats(raw) {
  const out = [], used = new Set();
  (Array.isArray(raw) ? raw : []).forEach(s => {
    const role = String(s && s.role || "");
    if (ROLES[role] && !used.has(role)) { used.add(role); out.push({ role, name: clip(s.name || ROLES[role].name, 24).replace(/[^\w .'-]/g, "") || ROLES[role].name }); }
  });
  ROLE_KEYS.forEach(r => { if (!used.has(r)) out.push({ role: r, name: ROLES[r].name }); });
  return out;
}
const sizeOf = b => (Number(b.size) === 25 ? 25 : 10);
// Table mood, set by the Just Listen buttons. It carries into every later turn.
const MOODS = {
  normal: "",
  heat: "TABLE MOOD: TURNED UP. The panel is fired up: sharper disagreements, bolder opinions, quick comebacks, friendly interrupting (\"Hold on, hold on...\"), and nobody gives ground easily. Still a warm, family-friendly tavern table: tease ideas, never people, no insults.",
  chill: "TABLE MOOD: KEEP IT CHILL. A relaxed, easygoing talk, like old friends swapping stories by the fire. Gentle agreeing and disagreeing, fond memories, a little humor, no pressure. Slower pace, warm tone."
};
const moodOf = b => (MOODS[b.mood] !== undefined ? b.mood : "normal");

// ---------- tool shapes ----------
const ITEM = {
  type: "object",
  properties: {
    name: { type: "string", description: "The pick, short (a name or title, with a year or detail in parentheses only if it helps)." },
    why: { type: "string", description: "One sentence on why it earned this spot (under 28 words)." },
    fact: { type: "string", description: "One short, accurate, well-documented fact that backs it up (a record, award, sales figure, date or first). Under 20 words." }
  },
  required: ["name", "why", "fact"]
};
const LINE = {
  type: "object",
  properties: {
    role: { type: "string", enum: ROLE_KEYS },
    stance: { type: "string", enum: ["agree", "challenge", "forgot", "pushback", "concede", "vote_in", "vote_out", "answer"] },
    line: { type: "string", description: "What this panelist says out loud, in character, 1-3 conversational sentences (about 25-60 words). Refers to specific picks and to what the visitor or another panelist actually said." },
    item: { type: "string", description: "The pick this line is about, if any." }
  },
  required: ["role", "stance", "line"]
};
const BUILD_TOOL = {
  name: "serve_the_list",
  description: "Serve the first ranked list and the panel's opening reactions.",
  input_schema: {
    type: "object",
    properties: {
      clarify: { type: "object", description: "ONLY if the topic is too vague or too broad to rank well (like 'music' or 'food'). Then leave list empty.", properties: { question: { type: "string" }, choices: { type: "array", maxItems: 4, items: { type: "string" } } } },
      blocked: { type: "string", description: "ONLY if the topic breaks the ground rules: a friendly one-sentence explanation and a suggestion for a different topic. Then leave list empty." },
      title: { type: "string", description: "A short title for the list, like 'Top 10 Sitcoms of All Time'." },
      intro: { type: "string", description: "Two sentences: how this list was judged (the yardstick) and a reminder that rankings are opinion, so argue away." },
      list: { type: "array", items: ITEM, description: "Exactly the requested number of picks, ranked #1 first." },
      panel: { type: "array", items: LINE, description: "Exactly 4 opening reactions, one per seat, in this order: historian, stats, superfan, contrarian. Each agrees with a pick, challenges a pick, or says what got forgotten (stance agree | challenge | forgot). Make them disagree with each other a little." }
    },
    required: ["title", "intro", "list", "panel"]
  }
};
const TURN_TOOL = {
  name: "panel_responds",
  description: "The panel's response to the visitor's move.",
  input_schema: {
    type: "object",
    properties: {
      replies: { type: "array", minItems: 2, maxItems: 4, items: LINE, description: "2-4 panelists respond, in speaking order. For a what-about, ALL 4 respond and vote (stance vote_in or vote_out)." },
      change: {
        type: "object",
        description: "A change to the PANEL'S list, only if 3 or more of the 4 panelists were persuaded. Otherwise type none.",
        properties: {
          type: { type: "string", enum: ["none", "move", "add", "remove"] },
          item: { type: "string", description: "The exact name of the pick being moved or removed, or the new pick being added." },
          to: { type: "integer", description: "move/add: the new rank number (1 = top)." },
          why: { type: "string", description: "add: one sentence on why it earned the spot." },
          fact: { type: "string", description: "add: one accurate supporting fact." },
          bumped: { type: "string", description: "add: the exact name of the pick that drops off to make room (usually the last one). remove: the pick that moves up into the open last spot is handled automatically, so leave this empty." },
          replace: { type: "object", description: "remove: a new pick to fill the empty last spot.", properties: { name: { type: "string" }, why: { type: "string" }, fact: { type: "string" } } }
        },
        required: ["type"]
      },
      verdict: { type: "string", description: "One short line summing up what happened, like 'The panel voted 3-1: it's in at #7!' or 'Two of four agree, so it stays put.'" }
    },
    required: ["replies", "change", "verdict"]
  }
};
const LISTEN_TOOL = {
  name: "panel_talks",
  description: "The panel keeps the conversation going on its own while the visitor listens.",
  input_schema: {
    type: "object",
    properties: {
      replies: { type: "array", minItems: 4, maxItems: 6, items: LINE, description: "4-6 lines of the panel talking to EACH OTHER, in speaking order. Every seat speaks at least once. Each line reacts to what was just said." }
    },
    required: ["replies"]
  }
};
const VOTE_TOOL = {
  name: "final_vote",
  description: "The Final Vote: the panel re-ranks its list after the night's debate.",
  input_schema: {
    type: "object",
    properties: {
      replies: { type: "array", minItems: 4, maxItems: 4, items: LINE, description: "Exactly 4 short vote speeches, one per seat (historian, stats, superfan, contrarian): which pick each one wants moved up or down, or kept, and why. 1-2 sentences each." },
      list: { type: "array", items: ITEM, description: "The panel's FINAL list after the vote, ranked #1 first, the same number of picks as now. Keep the existing picks and their exact names; move picks only where the debate tonight earned it (usually 2-5 moves). Swap a pick out only if the talk at the table strongly supports it." },
      verdict: { type: "string", description: "One short line on the result, like 'The votes are in: two picks moved up, one slid down, and #1 holds!'" }
    },
    required: ["replies", "list", "verdict"]
  }
};
const LASTCALL_TOOL = {
  name: "last_call",
  description: "The Last Call report at the end of the debate.",
  input_schema: {
    type: "object",
    properties: {
      headline: { type: "string" },
      summary: { type: "array", items: { type: "string" }, description: "Paragraphs recapping the night's debate: the yardstick, the big arguments, who won which points, and what the visitor brought to the table. Bold 1-3 key words per paragraph with **double asterisks**." },
      agreements: { type: "array", maxItems: 6, items: { type: "string" }, description: "Picks or points everyone ended up agreeing on." },
      disagreements: { type: "array", maxItems: 8, items: { type: "object", properties: { item: { type: "string" }, panel: { type: "string", description: "Where the panel has it (rank or 'not on the list')." }, you: { type: "string", description: "Where the visitor has it." }, note: { type: "string", description: "One sentence on the heart of the disagreement." } }, required: ["item", "panel", "you", "note"] } },
      toasts: { type: "array", items: LINE, description: "4 closing one-liners, one per seat, raising a mug to the debate. stance answer." },
      words: { type: "array", maxItems: 6, items: { type: "object", properties: { term: { type: "string" }, plain: { type: "string", description: "Plain-English meaning in one sentence." } }, required: ["term", "plain"] }, description: "Words to Know from tonight's debate, explained in everyday language." }
    },
    required: ["headline", "summary", "disagreements", "toasts", "words"]
  }
};
const BLEND_TOOL = {
  name: "blended_report",
  description: "One combined report.",
  input_schema: {
    type: "object",
    properties: {
      headline: { type: "string" },
      paragraphs: { type: "array", items: { type: "string" }, description: "The combined report: keep what both agree on, add the other perspective's good points and extra picks, and settle differences fairly and positively. Bold key words with **double asterisks**." },
      added: { type: "array", maxItems: 8, items: { type: "string" }, description: "Picks or ideas the other perspective added." }
    },
    required: ["headline", "paragraphs"]
  }
};

// ---------- parts ----------
async function build(b) {
  const size = sizeOf(b), seats = cleanSeats(b.seats), topic = clip(b.topic, 160).trim();
  if (!topic) throw new Error("no_topic");
  const system = `You run THE RANKING DEBATE, a round table at a cozy tavern where four panelists argue about ranked lists with a visitor.
THE PANEL TONIGHT:
${seatText(seats)}
${GROUND_RULES}
YOUR JOB NOW: build the first Top ${size} list for the visitor's topic, ranked #1 first, then give each panelist's opening reaction. ${SEARCH_ON ? "Use web search to check the facts you use as proof (records, sales, awards, dates), and for a local topic, to confirm each place is real (and still open, unless the list is about the past). Then call serve_the_list." : "Call serve_the_list."}
The list should be a strong, defensible starting point that mixes the obvious greats with a couple of picks worth arguing about. Each pick gets one 'why' and one true supporting fact. Openings: each panelist speaks to the visitor and the table in character, names a specific pick, and they shouldn't all agree.`;
  const user = `Topic: ${topic}\nList size: Top ${size}`;
  const check = i => i && (i.clarify && i.clarify.question || i.blocked || (Array.isArray(i.list) && i.list.length >= Math.min(size, 8) && Array.isArray(i.panel) && i.panel.length >= 3));
  const out = await tryTwice(m => callTool(system, BUILD_TOOL, user, size === 25 ? 7000 : 4500, check, m, SEARCH_ON && m === MODEL));
  if (out.clarify && out.clarify.question && !(out.list && out.list.length)) return { clarify: { question: clip(out.clarify.question, 200), choices: (out.clarify.choices || []).slice(0, 4).map(c => clip(c, 80)) } };
  if (out.blocked && !(out.list && out.list.length)) return { blocked: clip(out.blocked, 300) };
  return {
    title: clip(out.title, 90), intro: clip(out.intro, 400),
    list: cleanList(out.list, size),
    panel: cleanLines(out.panel, 4)
  };
}

async function turn(b) {
  const size = sizeOf(b), seats = cleanSeats(b.seats), topic = clip(b.topic, 160);
  const action = ["challenge", "debate", "whatabout", "ask"].includes(b.action) ? b.action : "challenge";
  const text = clip(b.text, 700).trim();
  if (!text) throw new Error("empty");
  const target = ROLES[b.target] ? b.target : "";
  const moves = {
    challenge: `The visitor CHALLENGES a pick (it shouldn't be on the list, or it belongs higher or lower). Panelists who agree back them up; others push back with reasons and facts. Only if 3 or more of 4 are persuaded, change the panel's list (move or remove). Otherwise change type none, and say it stays put.`,
    debate: `The visitor DEBATES BACK${target ? ` at ${ROLES[target].name} (${target}), who must answer first` : ""}. Answer their actual argument point by point. Panelists can concede good points (stance concede) or hold firm (stance pushback). Change the list only if 3 or more of 4 are persuaded.`,
    whatabout: `The visitor says WHAT ABOUT... a pick that isn't on the panel's list. All 4 panelists respond and vote (vote_in or vote_out) with a reason. If 3 or 4 vote in, add it (change type add) at a fair rank and bump the last pick off. A 2-2 tie means it stays off the panel's list, but say the visitor can keep it on their own list. If it's already on the list, say so and argue about its rank instead.`,
    ask: `The visitor ASKS the panel a question or wants something clarified. Answer it clearly and in character (stance answer). If the question is vague, one panelist asks a quick clarifying question back. No list change.`
  }[action];
  const system = `You run THE RANKING DEBATE, a round table at a cozy tavern. Topic: "${topic}" (Top ${size}).
THE PANEL TONIGHT:
${seatText(seats)}
${GROUND_RULES}
THE VISITOR'S MOVE: ${moves}
${MOODS[moodOf(b)]}
Keep it lively: panelists can react to each other ("Oh, come on, ${seats[0].name}..."), use first names, and stay in character. Respect a good argument from the visitor; it's fun when the visitor wins a point. Use exact pick names from the list when changing it. Then call panel_responds.`;
  const user = `THE PANEL'S LIST NOW:\n${listText(b.list)}\n\nTHE VISITOR'S OWN LIST:\n${listText(b.mine)}\n\nRECENT TALK AT THE TABLE:\n${historyText(b.history)}\n\nTHE VISITOR SAYS (${action}): ${text}`;
  const check = i => i && Array.isArray(i.replies) && i.replies.length >= 1 && i.change;
  const out = await tryTwice(m => callTool(system, TURN_TOOL, user, 2500, check, m, false));
  const c = out.change || {};
  const change = { type: ["move", "add", "remove"].includes(c.type) && action !== "ask" ? c.type : "none" };
  if (change.type !== "none") {
    change.item = clip(c.item, 120);
    if (c.to) change.to = Math.max(1, Math.min(size, parseInt(c.to, 10) || size));
    if (change.type === "add") { change.why = clip(c.why, 240); change.fact = clip(c.fact, 200); change.bumped = clip(c.bumped, 120); }
    if (change.type === "remove" && c.replace && c.replace.name) change.replace = { name: clip(c.replace.name, 120), why: clip(c.replace.why, 240), fact: clip(c.replace.fact, 200) };
  }
  return { replies: cleanLines(out.replies, 4), change, verdict: clip(out.verdict, 200) };
}

async function listen(b) {
  const size = sizeOf(b), seats = cleanSeats(b.seats), topic = clip(b.topic, 160);
  const mode = ["round", "heat", "chill", "vote"].includes(b.mode) ? b.mode : "round";
  const mood = mode === "heat" ? "heat" : mode === "chill" ? "chill" : moodOf(b);
  const head = `You run THE RANKING DEBATE, a round table at a cozy tavern. Topic: "${topic}" (Top ${size}).
THE PANEL TONIGHT:
${seatText(seats)}
${GROUND_RULES}
${MOODS[mood]}
THE VISITOR IS SITTING BACK AND LISTENING, so the panelists talk to each other (first names are fine), not to the visitor. Never repeat a point or a fact already used at the table: bring new picks, new angles and new facts.`;
  const user = `THE PANEL'S LIST NOW:\n${listText(b.list)}\n\nTHE TALK SO FAR:\n${historyText(b.history, 30)}`;
  if (mode === "vote") {
    const system = head + `
IT'S THE FINAL VOTE: each panelist casts a vote on how the list should finally stand, based on everything said tonight (including the visitor's points). Then give the final ranked list. Use exact pick names from the current list. Then call final_vote.`;
    const check = i => i && Array.isArray(i.replies) && i.replies.length >= 2 && Array.isArray(i.list) && i.list.length >= Math.min(size, 8);
    const out = await tryTwice(m => callTool(system, VOTE_TOOL, user, size === 25 ? 5000 : 3000, check, m, false));
    return { replies: cleanLines(out.replies, 4), list: cleanList(out.list, size), verdict: clip(out.verdict, 200) };
  }
  const job = {
    round: "ANOTHER ROUND: pick up the debate where it left off and take it somewhere new: a pick that hasn't been argued yet, a matchup between two picks, or a pick that might be ranked too high or too low.",
    heat: "TURN UP THE HEAT: the panel takes the hottest disagreement at the table and goes at it harder, with bold claims and quick comebacks.",
    chill: "KEEP IT CHILL: the panel settles in for a relaxed chat about the list: favorite memories, fun stories behind the picks, and easy back-and-forth."
  }[mode];
  const system = head + `\n${job} Then call panel_talks.`;
  const check = i => i && Array.isArray(i.replies) && i.replies.length >= 2;
  const out = await tryTwice(m => callTool(system, LISTEN_TOOL, user, 2500, check, m, false));
  return { replies: cleanLines(out.replies, 6), mood };
}

async function lastcall(b) {
  const size = sizeOf(b), seats = cleanSeats(b.seats), topic = clip(b.topic, 160), long = !!b.long;
  const system = `You run THE RANKING DEBATE, a round table at a cozy tavern. It's LAST CALL: write the closing report for the visitor. Topic: "${topic}" (Top ${size}).
THE PANEL TONIGHT:
${seatText(seats)}
${GROUND_RULES}
Write the summary as ${long ? "8-10 rich paragraphs (about 900-1,300 words): an extended recap with the key arguments for the top picks, the best facts used as proof, the biggest swings, and what the visitor's own list says about their taste" : "4-5 paragraphs (about 450-650 words)"}. Compare THE PANEL'S LIST with THE VISITOR'S LIST honestly: where they match, where they split, and why. If the visitor never changed their list, compare it anyway and invite them to make it their own next time. Then call last_call.`;
  const user = `THE PANEL'S FINAL LIST:\n${listText(b.list)}\n\nTHE VISITOR'S FINAL LIST:\n${listText(b.mine)}\n\nTHE DEBATE:\n${historyText(b.history, 40)}`;
  const check = i => i && Array.isArray(i.summary) && i.summary.length >= 2;
  const out = await tryTwice(m => callTool(system, LASTCALL_TOOL, user, long ? 6000 : 3500, check, m, false));
  return {
    headline: clip(out.headline, 120),
    summary: (out.summary || []).slice(0, 12).map(p => clip(p, 1600)),
    agreements: (out.agreements || []).slice(0, 6).map(a => clip(a, 240)),
    disagreements: (out.disagreements || []).slice(0, 8).map(d => ({ item: clip(d.item, 120), panel: clip(d.panel, 40), you: clip(d.you, 40), note: clip(d.note, 260) })),
    toasts: cleanLines(out.toasts, 4),
    words: (out.words || []).slice(0, 6).map(w => ({ term: clip(w.term, 60), plain: clip(w.plain, 240) }))
  };
}

async function blend(b) {
  const system = `You help THE RANKING DEBATE blend a second perspective into the visitor's Last Call report. Topic: "${clip(b.topic, 160)}".
${GROUND_RULES}
Combine the two into one stronger report. Keep the tavern-debate spirit. Be positive: present the other perspective as extra ideas and a fresh angle, never as fixing mistakes. If the other perspective states a fact that conflicts with the report, prefer the well-documented one, or say sources differ. Then call blended_report.`;
  const user = `OUR REPORT:\n${clip(b.report, 9000)}\n\nTHE OTHER PERSPECTIVE (pasted by the visitor from another AI):\n${clip(b.other, 9000)}`;
  const out = await tryTwice(m => callTool(system, BLEND_TOOL, user, 4000, i => i && Array.isArray(i.paragraphs) && i.paragraphs.length, m, false));
  return { headline: clip(out.headline, 120), paragraphs: out.paragraphs.slice(0, 14).map(p => clip(p, 1800)), added: (out.added || []).slice(0, 8).map(a => clip(a, 200)) };
}

// ---------- helpers ----------
async function anthropic(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("api_" + r.status + " " + t.slice(0, 200)); }
  return r.json();
}
// Calls Claude and returns the input of the named tool. With search on, Claude may look things up on the web first.
async function callTool(system, tool, user, maxTokens, check, model, search) {
  const m = model || MODEL;
  const tools = search ? [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }, tool] : [tool];
  const messages = [{ role: "user", content: [{ type: "text", text: user }] }];
  let force = !search;
  for (let round = 0; round < 3; round++) {
    const data = await anthropic({
      model: m, max_tokens: maxTokens, system,
      ...(/haiku/i.test(m) ? { thinking: { type: "disabled" } } : {}),
      tools, tool_choice: force ? { type: "tool", name: tool.name } : { type: "auto" },
      messages
    });
    const block = (data.content || []).find(x => x.type === "tool_use" && x.name === tool.name);
    if (block && block.input && check(block.input)) return block.input;
    if (data.stop_reason === "max_tokens" || !search || block) break;
    // Searching paused or finished without serving the list: keep going, then insist on the tool.
    messages.push({ role: "assistant", content: data.content });
    if (data.stop_reason !== "pause_turn") {
      messages.push({ role: "user", content: [{ type: "text", text: `Now call ${tool.name} with the full answer.` }] });
      force = true;
    }
  }
  throw new Error("bad_shape");
}
async function tryTwice(fn) {
  try { return await fn(MODEL); } catch (e) { console.error("retry", e.message); return await fn(FAST); }
}
function clip(s, n) { return String(s == null ? "" : s).slice(0, n); }
function cleanList(list, size) {
  return (Array.isArray(list) ? list : []).slice(0, size).map(x => ({ name: clip(x && x.name, 120), why: clip(x && x.why, 260), fact: clip(x && x.fact, 220) })).filter(x => x.name);
}
function cleanLines(lines, max) {
  return (Array.isArray(lines) ? lines : []).filter(l => l && ROLES[l.role] && l.line).slice(0, max)
    .map(l => ({ role: l.role, stance: clip(l.stance, 20), line: clip(l.line, 600), item: clip(l.item, 120) }));
}
function listText(list) {
  const a = Array.isArray(list) ? list.slice(0, 25) : [];
  if (!a.length) return "(empty)";
  return a.map((x, i) => `#${i + 1} ${clip(x && x.name, 120)}`).join("\n");
}
function historyText(h, max) {
  const a = Array.isArray(h) ? h.slice(-(max || 24)) : [];
  if (!a.length) return "(just getting started)";
  return a.map(x => `${clip(x && x.who, 40)}: ${clip(x && x.text, 600)}`).join("\n");
}
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
  const now = Date.now(), hr = 3600e3;
  const list = (hits.get(ip) || []).filter(t => now - t < hr);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > HOURLY_LIMIT;
}

// ---------- handler ----------
module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "ranking-debate"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  if (req.method === "GET") return res.json({ ok: true, anthropic_key_set: !!process.env.ANTHROPIC_API_KEY, model: MODEL, fast_model: FAST, web_search: SEARCH_ON });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "missing_key" });
  if (limited(req)) return res.status(429).json({ error: "slow_down", message: "The table's getting loud! Take a short break and come back soon." });
  const body = req.body || {};
  try {
    if (body.part === "build") return res.json(await build(body));
    if (body.part === "turn") return res.json(await turn(body));
    if (body.part === "listen") return res.json(await listen(body));
    if (body.part === "lastcall") return res.json(await lastcall(body));
    if (body.part === "blend") return res.json(await blend(body));
    return res.status(400).json({ error: "unknown_part" });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: "failed", message: "The table hit a snag. Please try again." });
  }
};

// ---------- website lock ----------
// Only answer this tool's own pages and Paul's websites, so nobody else can run the tool on his credits.
// Add more sites in Vercel with an ALLOWED_SITES setting (comma separated); set LOCK_OFF to 1 to switch the lock off.
function allowedRequest(req) {
  if (String(process.env.LOCK_OFF || "") === "1") return true;
  const sites = ["nusparkpublishing.com", "nusparkmarketing.com", "nusparklearnwow.com"]
    .concat(String(process.env.ALLOWED_SITES || "").split(",").map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  const ok = u => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === host || h === "localhost" || h === "127.0.0.1" || sites.some(d => h === d || h.endsWith("." + d));
    } catch (e) { return false; }
  };
  const origin = req.headers.origin, ref = req.headers.referer || req.headers.referrer;
  if (origin && origin !== "null") return ok(origin);
  if (ref) return ok(ref);
  return req.method === "GET";
}
function blockRequest(res) {
  res.statusCode = 403;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: "not_allowed", message: "This tool only works on NuSpark websites." }));
}
