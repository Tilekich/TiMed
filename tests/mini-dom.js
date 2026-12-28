/**
 * Just enough of a document for the screens that build their own markup: a test can press only a button that is
 * really there and visible. It is not a browser, so layout, focus and events are checked in a real one.
 */
const VOID = new Set(['input', 'br', 'hr', 'img']);
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#039;': "'", '&nbsp;': '\u00a0', '&amp;': '&' };
const decode = (text) => text.replace(/&(?:lt|gt|quot|#0?39|nbsp|amp);/g, (entity) => ENTITIES[entity]);
const attribute = (name) => `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

function compile(selector) {
  return selector.split(',').map((part) => part.trim().split(/\s+/).map((compound) => {
    const tests = [];
    const rest = compound.replace(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|([\w-]+)))?\]|:checked|^[a-z][\w-]*/g, (token, name, style, key, quoted, plain) => {
      if (name) tests.push((node) => node.id === name);
      else if (style) tests.push((node) => (node.attributes.get('class') ?? '').split(/\s+/).includes(style));
      else if (key) tests.push((node) => node.attributes.has(key) && [undefined, node.attributes.get(key)].includes(quoted ?? plain));
      else if (token === ':checked') tests.push((node) => node.checked);
      else tests.push((node) => node.tag === token);
      return '';
    });
    if (rest) throw new Error(`Selector not supported in tests: ${selector}`);
    return (node) => tests.every((check) => check(node));
  }));
}

class Element {
  constructor(tag, attributes = new Map()) {
    Object.assign(this, { tag, attributes, nodes: [], parentElement: null, isRoot: false });
    this.dataset = new Proxy({}, {
      get: (_, name) => attributes.get(attribute(String(name))),
      set: (_, name, value) => { attributes.set(attribute(String(name)), String(value)); return true; },
      deleteProperty: (_, name) => attributes.delete(attribute(String(name))) || true,
      has: (_, name) => attributes.has(attribute(String(name))),
      ownKeys: () => [...attributes.keys()].filter((key) => key.startsWith('data-'))
        .map((key) => key.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())),
      getOwnPropertyDescriptor: (_, name) => ({ enumerable: true, configurable: true, value: attributes.get(attribute(String(name))) })
    });
  }
  get id() { return this.attributes.get('id') ?? ''; }
  get name() { return this.attributes.get('name') ?? ''; }
  get children() { return this.nodes.filter((node) => node instanceof Element); }
  get isConnected() { return this.isRoot || Boolean(this.parentElement?.isConnected); }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(value) { this.toggle('hidden', value); }
  get disabled() { return this.attributes.has('disabled'); }
  set disabled(value) { this.toggle('disabled', value); }
  get checked() { return this.attributes.has('checked'); }
  set checked(value) { this.toggle('checked', value); }
  toggle(name, on) { if (on) this.attributes.set(name, ''); else this.attributes.delete(name); }
  get options() { return this.querySelectorAll('option'); }
  get selectedOptions() {
    const chosen = this.options.filter((option) => option.attributes.has('selected')).at(-1) ?? this.options[0];
    return chosen ? [chosen] : [];
  }
  get value() { return this.tag === 'select' ? this.selectedOptions[0]?.value ?? '' : this.attributes.get('value') ?? ''; }
  set value(value) {
    if (this.tag !== 'select') this.attributes.set('value', String(value));
    else for (const option of this.options) option.toggle('selected', option.value === value);
  }
  get elements() {
    return new Proxy({}, { get: (_, name) => this.querySelectorAll('input, select, button').find((node) => node.name === name) });
  }
  get textContent() { return this.nodes.map((node) => typeof node === 'string' ? node : node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.nodes = [String(value)]; }
  set innerHTML(html) { this.replaceChildren(); this.insertAdjacentHTML('beforeend', html); }
  replaceChildren() { for (const child of this.children) child.parentElement = null; this.nodes = []; }
  remove() { const parent = this.parentElement; parent.nodes = parent.nodes.filter((node) => node !== this); this.parentElement = null; }
  insertAdjacentHTML(_position, html) {
    let current = this;
    let last = 0;
    for (const match of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|[^">])*)>/gi)) {
      if (match.index > last) current.nodes.push(decode(html.slice(last, match.index)));
      last = match.index + match[0].length;
      const tag = match[2].toLowerCase();
      if (match[1]) {
        if (current.tag !== tag || current === this) throw new Error(`Unbalanced </${tag}> in <${current.tag}>`);
        current = current.parentElement;
        continue;
      }
      const attributes = new Map([...match[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value = '']) => [name, decode(value)]));
      const element = new Element(tag, attributes);
      element.parentElement = current;
      current.nodes.push(element);
      if (!VOID.has(tag)) current = element;
    }
    if (current !== this) throw new Error(`<${current.tag}> is never closed`);
    if (last < html.length) this.nodes.push(decode(html.slice(last)));
  }
  matches(selector) {
    return compile(selector).some((chain) => {
      if (!chain.at(-1)(this)) return false;
      let node = this.parentElement;
      for (const step of chain.slice(0, -1).reverse()) {
        while (node && !step(node)) node = node.parentElement;
        if (!node) return false;
        node = node.parentElement;
      }
      return true;
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  get isVisible() { return !this.hidden && (this.parentElement?.isVisible ?? this.isRoot); }
  /** What a person can read. */
  get visibleText() {
    return this.hidden ? '' : this.nodes.map((node) => typeof node === 'string' ? node : node.visibleText).join('').replace(/\s+/g, ' ');
  }
}

export function createDocument(html) {
  const root = new Element('body');
  root.isRoot = true;
  root.innerHTML = html;
  return root;
}
