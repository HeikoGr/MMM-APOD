const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "MMM-APOD.js"), "utf8");
const FIXTURE = require("./fixtures/apod-basic.json");
const HOUR = 60 * 60 * 1000;

/** Listener bookkeeping shared by fake elements and the fake document: `dispatch` calls them in order. */
function eventTarget(target) {
	target.listeners = [];
	target.addEventListener = (type, fn, capture = false) => target.listeners.push({ type, fn, capture });
	target.removeEventListener = (type, fn, capture = false) => {
		target.listeners = target.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === capture));
	};
	return target;
}

/** Minimal DOM: enough for getDom (createElement, textContent, appendChild, style) and the popup. */
function fakeDocument() {
	const createElement = (tagName) =>
		eventTarget({
			tagName: tagName.toUpperCase(),
			children: [],
			style: {},
			textContent: "",
			className: "",
			parent: null,
			appendChild(child) {
				this.children.push(child);
				child.parent = this;
				return child;
			},
			remove() {
				if (!this.parent) return;
				this.parent.children = this.parent.children.filter((child) => child !== this);
				this.parent = null;
			},
		});
	return eventTarget({ createElement, body: createElement("body") });
}

/**
 * A click on `target` as the browser dispatches it: document's capture listeners first (they may stop the event),
 * then the target's own listeners. Returns the event so callers can check whether it was swallowed.
 */
function click(document, target) {
	const event = {
		type: "click",
		stopped: false,
		defaultPrevented: false,
		stopPropagation() {
			this.stopped = true;
		},
		preventDefault() {
			this.defaultPrevented = true;
		},
	};
	for (const l of [...document.listeners]) if (l.type === "click" && l.capture) l.fn(event);
	if (!event.stopped) for (const l of [...target.listeners]) if (l.type === "click") l.fn(event);
	return event;
}

/**
 * Loads the module into a sandbox with a simulated clock and fetch. `respond(n)` answers the n-th request
 * with a fetch-like response or throws.
 */
function loadModule({ respond, config = {}, position = "top_left" } = {}) {
	let definition;
	let now = 0;
	const timers = [];
	const requests = [];
	const errors = [];
	const sandbox = {
		Module: { register: (_name, def) => (definition = def) },
		Log: { info() {}, error: (message) => errors.push(String(message)) },
		document: fakeDocument(),
		URL,
		setTimeout: (fn, ms) => {
			const timer = { at: now + ms, fn };
			timers.push(timer);
			return timer;
		},
		clearTimeout: (timer) => {
			const index = timers.indexOf(timer);
			if (index !== -1) timers.splice(index, 1);
		},
		fetch: async (url) => {
			requests.push(url);
			return respond(requests.length);
		},
	};
	vm.runInNewContext(SOURCE, sandbox);
	const module = Object.assign(Object.create(definition), {
		name: "MMM-APOD",
		data: { position },
		config: { ...definition.defaults, ...config },
		translate: (key) => key,
		updateDom() {},
	});

	/** Runs every timer due up to `until`, letting each fetch settle. */
	async function advance(until) {
		for (;;) {
			timers.sort((a, b) => a.at - b.at);
			if (!timers.length || timers[0].at > until) break;
			const timer = timers.shift();
			now = timer.at;
			timer.fn();
			for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
		}
		now = until;
	}
	const nextIn = () => (timers.length ? Math.min(...timers.map((t) => t.at)) - now : null);
	return { module, requests, errors, advance, nextIn, document: sandbox.document };
}

const ok = () => ({ status: 200, json: async () => FIXTURE.slice(0, 1) });
const status = (code, headers = {}) => ({ status: code, headers: { get: (name) => headers[name] ?? null } });

test("normal operation: one request every six hours, only the newest entry", async () => {
	const { module, requests, advance, nextIn } = loadModule({ respond: ok });
	module.start();
	await advance(24 * HOUR);
	assert.equal(requests.length, 5);
	assert.equal(nextIn(), 6 * HOUR);
	const url = new URL(requests[0]);
	assert.equal(url.origin + url.pathname, "https://science.nasa.gov/wp-json/wp/v2/apod-basic/");
	assert.equal(url.searchParams.get("per_page"), "1");
	assert.equal(url.searchParams.has("api_key"), false);
});

test("a configured appid is sent as api_key", async () => {
	const { module, requests, advance } = loadModule({ respond: ok, config: { appid: "k ey" } });
	module.start();
	await advance(0);
	assert.equal(new URL(requests[0]).searchParams.get("api_key"), "k ey");
});

for (const [label, respond] of [
	["HTTP 500", () => status(500)],
	[
		"a network error",
		() => {
			throw new TypeError("fetch failed");
		},
	],
	["an empty list", () => ({ status: 200, json: async () => [] })],
	["an unknown media type", () => ({ status: 200, json: async () => [{ media_type: "other", hdurl: "x" }] })],
]) {
	test(`${label} from the start backs off instead of retrying every 2.5 s, and shows the error`, async () => {
		const { module, requests, advance, nextIn } = loadModule({ respond });
		module.start();
		await advance(HOUR);
		assert.ok(requests.length <= 12, `${requests.length} requests in the first hour`);
		await advance(48 * HOUR);
		assert.equal(module.retryDelayMs(), 6 * HOUR, "the backoff stops at updateInterval");
		assert.ok(nextIn() <= 6 * HOUR);
		const dom = module.getDom();
		assert.match(dom.textContent, /^MMM-APOD: /);
		assert.notEqual(dom.textContent, "LOADING");
	});
}

test("429 after a success is retried (Retry-After honoured) and the picture stays", async () => {
	const { module, requests, advance } = loadModule({
		respond: (n) => (n === 2 ? status(429, { "Retry-After": "120" }) : ok()),
	});
	module.start();
	await advance(6 * HOUR);
	assert.equal(requests.length, 2);
	assert.ok(module.apod, "the last picture is kept");
	await advance(6 * HOUR + 120 * 1000);
	assert.equal(requests.length, 3, "retried after Retry-After");
	assert.equal(module.error, null);
});

test("403 is not a final state either", async () => {
	const { module, requests, advance } = loadModule({ respond: (n) => (n === 1 ? status(403) : ok()) });
	module.start();
	await advance(10 * 1000);
	assert.equal(requests.length, 2);
	assert.ok(module.apod);
});

test("every real entry yields plain text, and the short description stays within the limit", () => {
	const { module } = loadModule({ respond: ok });
	for (const entry of FIXTURE) {
		module.processAPOD(entry);
		const { apod } = module;
		for (const field of ["title", "description", "copyright", "alt"]) {
			assert.doesNotMatch(apod[field], /[<>]/, `${entry.date} ${field}`);
		}
		assert.doesNotMatch(apod.description, /^Explanation:/);
		const short = module.shortText(apod.description, 200);
		assert.ok(short.length <= 200, `${entry.date}: ${short.length}`);
		assert.ok(apod.description.startsWith(short.replace(/…$/, "")));
	}
});

test("markup from the API never becomes elements: everything is text", () => {
	const { module } = loadModule({ respond: ok });
	const evil = '<img src=x onerror="alert(1)">Evil &amp; <b>bold</b>';
	module.processAPOD({
		media_type: "image",
		hdurl: "https://x/y.jpg",
		title: evil,
		copyright: evil,
		explanation: evil,
	});
	module.config.showDescription = true;
	const dom = module.getDom();
	const texts = dom.children.map((child) => child.textContent).filter(Boolean);
	assert.deepEqual(texts, ["Evil & bold", "© Evil & bold", "Evil & bold"]);
	assert.equal(dom.children.filter((child) => child.tagName === "IMG").length, 1, "only the APOD picture");
});

test("htmlToText decodes numeric and named entities and keeps unknown ones", () => {
	const { module } = loadModule({ respond: ok });
	assert.equal(module.htmlToText("A&#8217;s &#x2014; &hellip; &bogus; <br/>x"), "A’s — … &bogus; x");
	assert.equal(module.htmlToText(undefined), "");
});

test("shortText cuts at a sentence, else at a word", () => {
	const { module } = loadModule({ respond: ok });
	assert.equal(module.shortText("One. Two three four.", 12), "One.");
	assert.equal(module.shortText("no dots here at all", 10), "no dots…");
	assert.equal(module.shortText("abcdefghijkl", 5), "abcd…");
	assert.equal(module.shortText("short", 200), "short");
});

test("the alt text comes from the API, the title is the fallback", () => {
	const { module } = loadModule({ respond: ok });
	module.processAPOD({ media_type: "image", hdurl: "h", title: "T", alt: "A picture" });
	assert.equal(module.apod.alt, "A picture");
	module.processAPOD({ media_type: "image", hdurl: "h", title: "T" });
	assert.equal(module.apod.alt, "T");
});

/** A module with one processed picture, as getDom renders it. */
function withPicture(options = {}) {
	const loaded = loadModule({ respond: ok, ...options });
	loaded.module.start();
	loaded.module.processAPOD({
		media_type: "image",
		hdurl: "https://x/y.jpg",
		title: "Title",
		copyright: "Someone",
		explanation: "Explanation: The <b>full</b> description.",
	});
	return loaded;
}
const findImage = (dom) => dom.children.find((child) => child.tagName === "IMG");

test("a click on the picture opens the full description; the next click anywhere closes it and is swallowed", () => {
	const { module, document } = withPicture({ config: { maxDescriptionLength: 5 } });
	const image = findImage(module.getDom());
	assert.match(image.className, /popup-trigger/);

	click(document, image);
	assert.equal(document.body.children.length, 1);
	const popup = document.body.children[0];
	assert.equal(popup.className, "MMM-APOD-popup");
	assert.deepEqual(
		popup.children.map((child) => child.textContent),
		["Title", "The full description.", "© Someone"],
		"plain text, full length regardless of maxDescriptionLength",
	);

	const elsewhere = document.createElement("div");
	const closing = click(document, elsewhere);
	assert.equal(document.body.children.length, 0);
	assert.ok(closing.stopped && closing.defaultPrevented, "the closing click does not reach its target");
	assert.equal(document.listeners.length, 0, "no listener left behind");

	click(document, image);
	assert.equal(click(document, image).stopped, true, "a click on the picture closes instead of reopening");
	assert.equal(document.body.children.length, 0);
});

test("the background picture (fullscreen_below) opens the popup as well", () => {
	const { module, document } = withPicture({ position: "fullscreen_below" });
	const background = module.getDom().children.find((child) => child.className.startsWith("background"));
	click(document, background);
	assert.equal(document.body.children.length, 1);
});

test("hiding the module (e.g. a carousel slide change) closes the popup", () => {
	const { module, document } = withPicture();
	click(document, findImage(module.getDom()));
	module.suspend();
	assert.equal(document.body.children.length, 0);
	assert.equal(document.listeners.length, 0);
});

test("no popup when descriptionPopup is off or there is no description", () => {
	const off = withPicture({ config: { descriptionPopup: false } });
	const image = findImage(off.module.getDom());
	assert.equal(image.listeners.length, 0);
	assert.doesNotMatch(image.className, /popup-trigger/);

	const { module, document } = loadModule({ respond: ok });
	module.start();
	module.processAPOD({ media_type: "image", hdurl: "h", title: "T" });
	click(document, findImage(module.getDom()));
	assert.equal(document.body.children.length, 0);
});
