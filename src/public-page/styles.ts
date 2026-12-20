export const styles = `
:root {
  color-scheme: dark;
  --ink: #0b1317;
  --paper: #eeeae0;
  --secondary: #afbec2;
  --quiet: #98abb1;
  --rule: #35464c;
  --strong-rule: #687b80;
  --ochre: #d39b61;
  --focus: #e8b57c;
  --mono: "IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  --axis: 1.5rem;
  --columns: minmax(0, 46fr) minmax(0, 27fr) minmax(0, 27fr);
  font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  background: var(--ink);
  color: var(--paper);
  font-variant-numeric: tabular-nums;
}
* { box-sizing: border-box; }
body, h1, h2, h3, h4, p, dl, dd, ol { margin: 0; }
body { line-height: 1.5; overflow-wrap: anywhere; -webkit-text-size-adjust: 100%; }
h1, h2, h3, h4 { font-weight: 500; }
a { color: inherit; text-underline-offset: .2em; text-decoration-thickness: 1px; }
a:hover { color: var(--focus); }
a:focus-visible { outline: 3px solid var(--focus); outline-offset: 4px; }
a:focus-visible .out { color: var(--focus); }
.sr {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
}
.sheet { width: min(69rem, 90%); margin-inline: auto; padding-bottom: 3.75rem; }
.sheet > *, .plate > *, .line > *, .method > * { min-width: 0; }
.folio {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap;
  gap: .25rem 1rem; min-height: 3.75rem; padding-block: .5rem;
  border-bottom: 1px solid var(--rule); color: var(--secondary);
  font: .8125rem/1.45 var(--mono);
}
.back { display: inline-flex; align-items: center; gap: .6em; min-height: 2.75rem; text-decoration: none; }
.back svg { flex: none; width: 1.125rem; height: 1.125rem; color: var(--ochre); }
.back:hover { text-decoration: underline; }
.signature { letter-spacing: .025em; }
.plate {
  display: grid; grid-template-columns: minmax(0, 1fr) 35%; align-items: center;
  column-gap: 1rem; padding-block: 1rem 1.125rem;
}
.heading { padding-block: .625rem; }
h1 {
  font-size: clamp(2.625rem, 4.55vw, 3.75rem); line-height: 1.09;
  letter-spacing: -.041em; font-weight: 400; text-wrap: balance;
}
.dateline {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem 1.25rem;
  margin-top: 1rem; color: var(--secondary); font-size: 1rem; line-height: 1.5;
}
.city { color: var(--paper); font-weight: 500; font-size: 1.1875rem; }
.clock { display: inline-block; max-width: 100%; }
.statement { margin-top: .75rem; font-size: 1.125rem; line-height: 1.45; }
.engraving { display: block; width: 100%; height: auto; }
.comparison { position: relative; border-block: 1px solid var(--strong-rule); }
.comparison::before {
  content: ""; position: absolute; top: -2px; left: 0; width: 2.625rem;
  height: 3px; background: var(--ochre);
}
.column-head, .line { display: grid; grid-template-columns: var(--columns); }
.column-head {
  padding-block: .875rem; color: var(--secondary); font-size: 1rem; line-height: 1.4;
  font-weight: 500; border-bottom: 1px solid var(--strong-rule);
}
.column-head span:not(:first-child) { text-align: right; padding-right: var(--axis); }
.column-head span:first-child { color: var(--quiet); }
.column-head span:not(:first-child) { color: var(--paper); }
.board + .board { border-top: 1px solid var(--rule); }
.line { align-items: start; padding-block: 1.1875rem; }
.identity { padding-right: 1rem; font-weight: 400; }
.line:not(.only-gaps) > .board-heading { padding-top: .375rem; }
.model-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem 1rem; }
.model { font-size: 1.5rem; font-weight: 500; line-height: 1.3; letter-spacing: -.021em; }
.model-tail { display: inline-block; max-width: 100%; }
.memory { color: var(--secondary); font-size: .9375rem; line-height: 1.5; letter-spacing: .005em; }
.version { display: block; color: var(--secondary); margin-top: .25rem; font-size: 1rem; line-height: 1.4; font-weight: 400; }
.lane-label { color: var(--quiet); font-size: .9375rem; font-weight: 400; line-height: 1.5; }
.identity + .lane-label { margin-top: .625rem; padding-right: 1.25rem; }
.multiple > .identity { padding-block: 1.25rem .875rem; }
.multiple .line { border-top: 1px solid var(--rule); padding-block: 1rem 1.25rem; }
.multiple .lane-label { padding: .5rem 1.5rem 0 0; color: var(--secondary); font-size: 1rem; }
.lane-terms { display: block; margin-top: .1875rem; color: var(--quiet); font-size: .9375rem; }
.position { min-width: 0; padding-left: 1.25rem; text-align: right; }
.position dt {
  position: absolute; width: 1px; height: 1px; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap;
}
.position dd { min-width: 0; }
.empty { align-self: start; }
.empty dd {
  color: var(--secondary); font-size: 1.625rem; font-weight: 400;
  line-height: 2.75rem; padding-right: var(--axis);
}
.line.only-gaps { align-items: center; }
.only-gaps .empty { align-self: center; }
.quotes { list-style: none; padding: 0; min-width: 0; }
.quote { min-width: 0; }
.quote + .quote { margin-top: .875rem; padding-top: .875rem; border-top: 1px dotted var(--strong-rule); }
.price {
  display: inline-grid; grid-template-columns: minmax(0, auto) var(--axis);
  align-items: center; min-height: 2.75rem; max-width: 100%; vertical-align: middle;
  font-size: clamp(1.5rem, 2.25vw, 1.8125rem); line-height: 1.2;
  letter-spacing: -.022em; font-weight: 500; text-decoration: none;
}
.amount { min-width: 0; }
.amount, .money-end { text-decoration: underline; text-decoration-color: #9f886b; text-underline-offset: .18em; text-decoration-thickness: 1px; }
.money-end { display: inline-block; max-width: 100%; }
.price:hover .amount, .price:focus-visible .amount,
.price:hover .money-end, .price:focus-visible .money-end { text-decoration-color: currentColor; }
.out { width: .875rem; height: .875rem; justify-self: end; color: var(--ochre); transform: translateY(-.15rem); }
.details {
  margin-top: .25rem; padding-right: var(--axis); color: var(--secondary);
  font-size: .9375rem; line-height: 1.45;
}
.details p + p { margin-top: .1875rem; }
.details time { font-variant-numeric: tabular-nums; }
.seller { color: var(--paper); }
.seller bdi { unicode-bidi: isolate; }
.gap-note { margin-top: 1rem; color: var(--secondary); font-size: 1rem; max-width: 52rem; }
.method {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, .8fr);
  gap: .625rem 4rem; margin-top: 1.875rem;
}
.method h2 { grid-column: 1 / -1; font-size: 1.3125rem; letter-spacing: -.02em; line-height: 1.35; }
.method p { color: var(--secondary); font-size: 1rem; line-height: 1.55; max-width: 63ch; text-wrap: pretty; }
.imprint { border-top: 1px solid var(--rule); margin-top: 1.75rem; padding-top: 1rem; color: var(--quiet); font-size: .9375rem; }
@media (max-width: 66rem) {
  :root { --columns: minmax(0, 42fr) minmax(0, 29fr) minmax(0, 29fr); }
  .plate { grid-template-columns: minmax(0, 1fr) 32%; }
  .model-line { gap: .1875rem .875rem; }
  .model { font-size: 1.375rem; }
  .method { column-gap: 2.5rem; }
  .position { padding-left: .875rem; }
}
@media (max-width: 52rem) {
  .sheet { width: min(92%, 42rem); }
  .folio { min-height: 3.25rem; padding-block: .25rem; }
  .plate { grid-template-columns: minmax(0, 1fr) 28%; padding-block: 1.25rem; }
  .heading { padding: 0; }
  h1 { font-size: clamp(2.125rem, 5.4vw, 2.75rem); }
  .dateline { margin-top: .875rem; }
  .statement { font-size: 1.0625rem; margin-top: .625rem; }
  .column-head { display: none; }
  .line { display: block; padding-block: 1.125rem .875rem; }
  .identity { padding-right: 0; }
  .identity + .lane-label { margin-top: .5rem; padding-right: 0; }
  .line > .board-heading, .line > .identity { margin-bottom: .625rem; }
  .line:not(.only-gaps) > .board-heading { padding-top: 0; }
  .multiple > .identity { padding-block: 1.125rem .875rem; }
  .multiple .line { padding-block: .75rem .875rem; }
  .multiple .lane-label { padding: 0; margin-bottom: .5rem; }
  .position {
    display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between;
    gap: .125rem .5rem; padding: 0;
  }
  .position + .position { border-top: 1px solid #25373d; }
  .position dt {
    position: static; width: auto; height: auto; overflow: visible; clip-path: none;
    margin: 0; white-space: normal; text-align: left; color: var(--secondary);
    line-height: 1.4; font-size: 1rem; padding-block: .675rem;
  }
  .position dd { flex: 1 1 11.25rem; max-width: 100%; margin-left: auto; }
  .position:not(.empty) { padding-block: .25rem .75rem; }
  .empty dd { flex-basis: 3rem; font-size: 1.5rem; line-height: 2.25rem; }
  .empty dt { padding-block: .425rem; }
  .price { font-size: 1.5rem; }
  .details { margin-top: .1875rem; }
  .lane-terms { margin-top: .125rem; }
  .method { display: block; margin-top: 1.75rem; }
  .method p { margin-top: .625rem; }
}
@media (max-width: 38rem) {
  .sheet { width: 90%; padding-bottom: 2.5rem; }
  .folio { font-size: .75rem; column-gap: .625rem; }
  .back { gap: .375em; }
  .back svg { width: 1rem; height: 1rem; }
  .signature { letter-spacing: 0; }
  .plate { display: block; padding-block: 1.375rem 1.25rem; }
  .engraving { display: none; }
  h1 { font-size: clamp(2rem, 8.5vw, 2.5rem); line-height: 1.1; }
  .dateline { display: block; margin-top: .875rem; }
  .city { display: block; margin-bottom: .125rem; font-size: 1.125rem; }
  .statement { margin-top: .75rem; }
  .identity { display: flex; flex-wrap: wrap; align-items: baseline; gap: .125rem 1rem; line-height: 1.5; }
  .model-line { display: contents; }
  .model { flex-basis: 100%; font-size: 1.375rem; }
  .memory, .version { display: block; margin: 0; font-size: .9375rem; line-height: 1.5; }
  .version { color: var(--paper); }
}
@media (max-width: 23rem) {
  :root { --axis: 1.125rem; }
  .folio { font-size: .6875rem; }
  .price { font-size: 1.375rem; }
  .model { font-size: 1.3125rem; }
  .identity { column-gap: .75rem; }
  .position dd { flex-basis: 10.75rem; }
  .position.empty dd { flex-basis: 3rem; }
  .out { width: .75rem; height: .75rem; }
}
@media (max-width: 19rem) {
  .folio { align-items: flex-start; flex-direction: column; gap: 0; padding-bottom: .75rem; }
  .position:not(.empty) { display: block; }
  .position:not(.empty) dt { padding-block: .375rem 0; }
  .position:not(.empty) dd { margin-left: 0; }
  .position:not(.empty) .details { padding-right: 0; }
  .memory, .version { flex-basis: 100%; }
  .model-tail { display: inline; }
}
@media (forced-colors: active) {
  .amount, .money-end { text-decoration-color: currentColor; }
  .comparison::before { display: none; }
  .engraving { forced-color-adjust: none; }
  a:focus-visible { outline-color: Highlight; }
}
`;
