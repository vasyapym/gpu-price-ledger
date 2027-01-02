export const sheetStyles = `
:root {
  color-scheme: dark;
  --ink: #0b1317;
  --paper: #eeeae0;
  --secondary: #b4c2c5;
  --quiet: #99adb3;
  --rule: #35464c;
  --fine: #26383e;
  --strong: #687d83;
  --ochre: #d39b61;
  --focus: #f1bb80;
  --axis: 1.5rem;
  --measure: 68rem;
  --gutter: clamp(1.75rem, 4vw, 3.5rem);
  --mono: "IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-variant-numeric: tabular-nums;
  background: var(--ink);
  color: var(--paper);
}
* { box-sizing: border-box; }
body, h1, h2, h3, h4, p, ol, ul { margin: 0; }
body { line-height: 1.5; overflow-wrap: anywhere; -webkit-text-size-adjust: 100%; }
h1, h2, h3, h4 { font-weight: 500; }
a { color: inherit; text-decoration-thickness: 1px; text-underline-offset: .22em; }
a:hover { color: var(--focus); }
a:focus-visible { outline: 3px solid var(--focus); outline-offset: 4px; }
ol, ul { list-style: none; padding: 0; }
bdi { unicode-bidi: isolate; }
.sr {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
}
.sheet { width: min(var(--measure), 90%); margin-inline: auto; padding-bottom: 3.5rem; }
.folio, .plate, .edition-line, .board, .quote-line, .gap, .model-line, .details { min-width: 0; }
.folio > *, .plate > *, .edition-line > *, .board > *, .quote-line > *,
.gap > *, .model-line > *, .details > * { min-width: 0; }
.folio {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: .25rem 1rem; min-height: 3.5rem; padding-block: .375rem;
  border-bottom: 1px solid var(--rule); color: var(--secondary);
  font: .8125rem/1.45 var(--mono);
}
.back { display: inline-flex; align-items: center; gap: .6em; min-height: 2.75rem; text-decoration: none; }
.back svg { flex: none; width: 1.125rem; height: 1.125rem; color: var(--ochre); }
.back:hover { text-decoration: underline; }
.signature { letter-spacing: .025em; }
.plate {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 29%);
  align-items: center; gap: 1.5rem; padding-block: 1.125rem 1.375rem;
}
.heading { padding-block: .625rem; }
h1 {
  font-size: clamp(2.5rem, 4.4vw, 3.625rem); line-height: 1.09;
  font-weight: 400; letter-spacing: -.045em; text-wrap: balance;
}
.engraving { display: block; width: 100%; height: auto; }
.index {
  display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 1rem;
  margin-top: .625rem; font-size: 1.0625rem; line-height: 1.4;
}
.index a { display: inline-flex; align-items: center; min-height: 2.75rem; text-decoration-color: var(--strong); }
.index a:hover, .index a:focus-visible { text-decoration-color: currentColor; }
.index > span { color: var(--ochre); font: .875rem/1 var(--mono); }
.edition { scroll-margin-block-start: 1.5rem; }
.edition:focus { outline: none; }
.edition:focus-visible .edition-line h2 { text-decoration: underline; text-underline-offset: .18em; text-decoration-color: var(--focus); text-decoration-thickness: 2px; }
.edition + .edition { margin-top: clamp(3rem, 6vw, 5rem); }
.edition-head { position: relative; border-top: 1px solid var(--strong); padding-block: 1.125rem 1.1875rem; }
.edition-head::before {
  content: ""; position: absolute; left: 0; top: -2px; width: 2.75rem; height: 3px; background: var(--ochre);
}
.edition-line { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .25rem 1.25rem; }
h2 { font-size: clamp(1.875rem, 3vw, 2.375rem); line-height: 1.2; letter-spacing: -.035em; font-weight: 500; }
.dateline { color: var(--secondary); font-size: 1rem; line-height: 1.5; }
.clock { display: inline-block; max-width: 100%; }
.qualifier, .statement { margin-top: .375rem; font-size: 1rem; line-height: 1.5; color: var(--secondary); }
.statement { color: var(--paper); }
.ledger { border-block: 1px solid var(--strong); }
.board {
  display: grid; grid-template-columns: minmax(0, 42fr) minmax(0, 58fr);
  align-items: start; column-gap: var(--gutter); padding-block: 1.5rem 1.625rem;
}
.board + .board { border-top: 1px solid var(--rule); }
.identity h3 { font-size: 1rem; font-weight: 400; }
.model-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: .125rem .875rem; }
.model { font-size: clamp(1.375rem, 2.1vw, 1.625rem); line-height: 1.27; font-weight: 500; letter-spacing: -.023em; text-wrap: pretty; }
.memory { color: var(--secondary); font-size: .9375rem; line-height: 1.5; white-space: normal; text-wrap: balance; }
.variant { display: block; margin-top: .375rem; color: var(--paper); font-size: 1.0625rem; line-height: 1.4; }
.part {
  display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: baseline;
  column-gap: .625rem; margin-top: .5625rem; color: var(--secondary); font: .875rem/1.55 var(--mono);
}
.part bdi { min-width: 0; overflow-wrap: anywhere; }
.part-key { color: var(--quiet); font-size: .75rem; letter-spacing: .055em; }
.lane-label {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: .125rem 1.25rem;
  color: var(--quiet); font-size: .9375rem; line-height: 1.5; font-weight: 400;
}
.lane-label > * { min-width: 0; }
.shared-shipping { color: var(--quiet); }
.currency { color: var(--secondary); font: .875rem/1.5 var(--mono); }
.separator { color: var(--ochre); margin-inline: .25rem; }
.lane + .lane { margin-top: 1.25rem; padding-top: 1rem; border-top: 1px solid var(--strong); }
.quotes { margin-top: .25rem; }
.quote + .quote { border-top: 1px solid var(--fine); margin-top: .75rem; padding-top: .625rem; }
.quote-line, .gap {
  display: grid; grid-template-columns: minmax(0, 1fr) fit-content(60%);
  align-items: baseline; gap: .25rem 1rem;
}
.merchant { font-size: 1.125rem; line-height: 1.4; font-weight: 500; text-wrap: pretty; }
.seller { font-weight: 400; font-size: .9375rem; color: var(--secondary); margin-top: .1875rem; }
.price {
  display: inline-grid; grid-template-columns: minmax(0, auto) var(--axis);
  align-items: center; justify-self: end; min-height: 2.75rem; max-width: 100%;
  font-size: clamp(1.625rem, 2.5vw, 1.9375rem); line-height: 1.25; font-weight: 500;
  letter-spacing: -.025em; text-decoration: none; text-align: right;
}
.amount { min-width: 0; white-space: normal; overflow-wrap: anywhere; font-variant-numeric: lining-nums tabular-nums; }
.amount.extended { white-space: normal; overflow-wrap: anywhere; }
.amount, .amount-end { text-decoration: underline; text-decoration-color: #aa8b67; text-decoration-thickness: 1px; text-underline-offset: .17em; }
.amount-end { display: inline-block; max-width: 100%; }
.price:hover .amount, .price:hover .amount-end, .price:focus-visible .amount, .price:focus-visible .amount-end { text-decoration-color: currentColor; }
.out { width: .875rem; height: .875rem; color: var(--ochre); justify-self: end; transform: translateY(-.125rem); }
.price:hover .out, .price:focus-visible .out { color: var(--focus); }
.details {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: .125rem 1.25rem;
  margin-top: .0625rem; color: var(--secondary); font-size: .9375rem; line-height: 1.5;
}
.shipping { color: var(--quiet); }
.lane + .gaps { margin-top: .875rem; border-top: 1px solid var(--fine); padding-top: .5rem; }
.gap { color: var(--secondary); font-size: 1rem; line-height: 1.5; padding-block: .25rem; }
.gap + .gap { border-top: 1px solid var(--fine); }
.dash { font-size: 1.5rem; line-height: 1.3; padding-right: var(--axis); justify-self: end; color: var(--quiet); }
.unpriced .identity { align-self: center; }
.unpriced .listings { align-self: center; }
.notice {
  margin-bottom: 1.5rem; padding: .625rem .75rem;
  border: 1px solid var(--rule); border-left: 3px solid var(--ochre);
  color: var(--secondary); font-size: .9375rem; line-height: 1.5;
}
.imprint { color: var(--quiet); font-size: .875rem; line-height: 1.5; margin-top: 1.25rem; }
@media (max-width: 64rem) {
  .sheet { width: 92%; }
  .board { grid-template-columns: minmax(0, 40fr) minmax(0, 60fr); column-gap: 1.75rem; }
  .plate { grid-template-columns: minmax(0, 1fr) 28%; }
  .model-line { column-gap: .75rem; }
  .merchant { font-size: 1.0625rem; }
  .details, .lane-label { column-gap: 1rem; }
}
@media (max-width: 50rem) {
  .sheet { width: min(90%, 42rem); }
  .folio { min-height: 3.25rem; padding-block: .25rem; }
  .plate { grid-template-columns: minmax(0, 1fr) 26%; padding-block: 1.25rem; gap: .75rem; }
  .heading { padding: 0; }
  h1 { font-size: clamp(2.125rem, 5.4vw, 2.75rem); }
  .edition-head { padding-block: 1rem; }
  .board { display: block; padding-block: 1.25rem 1.375rem; }
  .identity { margin-bottom: .875rem; }
  .model { font-size: 1.5rem; }
  .variant { margin-top: .25rem; }
  .part { margin-top: .375rem; }
  .price { font-size: 1.6875rem; }
  .merchant { font-size: 1.125rem; }
  .unpriced .identity { margin-bottom: .625rem; }
}
@media (max-width: 38rem) {
  :root { --axis: 1.25rem; }
  .sheet { padding-bottom: 2.5rem; }
  .folio { font-size: .75rem; column-gap: .625rem; }
  .signature { letter-spacing: 0; }
  .back { gap: .375em; }
  .back svg { width: 1rem; height: 1rem; }
  .plate { display: block; padding-block: 1.125rem .75rem; }
  .engraving { display: none; }
  h1 { font-size: clamp(1.875rem, 8.15vw, 2.625rem); line-height: 1.12; }
  .index { margin-top: .3125rem; font-size: 1rem; column-gap: .875rem; }
  .edition-line { display: block; }
  .edition-head { padding-block: .875rem; }
  h2 { font-size: 1.75rem; }
  .dateline { margin-top: .25rem; font-size: .9375rem; }
  .qualifier, .statement { margin-top: .375rem; font-size: .9375rem; }
  .board { padding-block: 1.125rem 1.25rem; }
  .model { font-size: 1.375rem; }
  .model-line { column-gap: .75rem; row-gap: .0625rem; }
  .variant { font-size: 1rem; }
  .part { font-size: .84375rem; column-gap: .5rem; }
  .identity { margin-bottom: .75rem; }
  .price { font-size: 1.5rem; }
  .merchant { font-size: 1.0625rem; }
  .quote-line, .gap { column-gap: .625rem; }
  .details { font-size: .875rem; gap: .0625rem .875rem; }
  .seller { font-size: .875rem; }
  .lane-label { font-size: .875rem; gap: .0625rem .875rem; }
  .currency { font-size: .8125rem; }
  .quotes { margin-top: .1875rem; }
  .quote + .quote { margin-top: .75rem; padding-top: .5rem; }
  .edition + .edition { margin-top: 2.75rem; }
}
@media (max-width: 26rem) {
  .quote-line { grid-template-columns: minmax(0, 1fr) fit-content(64%); }
}
@media (max-width: 23rem) {
  :root { --axis: 1.125rem; }
  .price { font-size: 1.375rem; }
  .merchant { font-size: 1rem; }
  .model { font-size: 1.3125rem; }
  .out { width: .75rem; height: .75rem; }
  .quote-line { column-gap: .5rem; }
}
@media (max-width: 19rem) {
  .folio { align-items: flex-start; flex-direction: column; gap: 0; padding-bottom: .75rem; }
  .quote-line { display: flex; flex-direction: column; align-items: stretch; gap: .125rem; }
  .price { align-self: flex-end; }
  .memory { flex-basis: 100%; }
}
@media (forced-colors: active) {
  .amount, .amount-end { text-decoration-color: currentColor; }
  .edition-head::before { display: none; }
  .engraving { forced-color-adjust: none; }
  a:focus-visible { outline-color: Highlight; }
}
@media print {
  :root { color-scheme: light; --ink: white; --paper: #142126; --secondary: #33444a; --quiet: #41545b; --ochre: #754414; --rule: #a3acae; --fine: #c8ced0; --strong: #657379; }
  .sheet { width: 100%; padding-bottom: 0; }
  .folio { min-height: 0; padding-block: .5rem; justify-content: flex-end; }
  .back, .index, .out, .engraving { display: none; }
  .plate { display: block; padding-block: 1rem; }
  h1 { font-size: 2rem; }
  .edition + .edition { margin-top: 2rem; }
  .board, .quote { break-inside: avoid; }
  .edition-head, .identity, .lane-label { break-after: avoid; }
  .price { display: inline-block; min-height: 0; }
  .amount { white-space: normal; }
  .amount, .amount-end { text-decoration: none; }
}
`;
