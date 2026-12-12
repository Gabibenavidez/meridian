
type NoteProgress = { label: string; current: bigint; target: bigint };

type Position = {
  noteId: string;
  title: string;
  units: bigint;
  issueCost: bigint;
  claimable: bigint;
  status: string;
  tone: string;
  cap: bigint;
  progress: NoteProgress;
};

const amount = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
export const formatAsset = (value: bigint) => {
  const whole = value / 1_000_000n;
  const fraction = value % 1_000_000n;
  return amount.format(whole) + (fraction ? "." + String(fraction).padStart(6, "0").replace(/0+$/, "") : "");
};

const element = (id: string) => document.getElementById(id)!;

function progressMeter({ label, current, target }: NoteProgress) {
  const group = document.createElement("div");
  group.className = "investor-progress";
  const caption = document.createElement("span");
  caption.textContent = `${label} · ${formatAsset(current)} of ${formatAsset(target)} tUSDCx`;
  const meter = document.createElement("progress");
  meter.max = 100;
  meter.value = target > 0n ? Number((current > target ? target : current) * 10_000n / target) / 100 : 0;
  meter.setAttribute("aria-label", label);
  group.append(caption, meter);
  return group;
}

export function renderPositions(connected: boolean, positions?: readonly Position[]) {
  const list = element("portfolio-positions");
  const focus = document.activeElement?.closest<HTMLElement>("[data-position]")?.dataset.position;
  list.replaceChildren();
  for (const [id, metric] of [
    ["portfolio-cost", positions?.reduce((sum, position) => sum + position.issueCost, 0n)],
    ["portfolio-claimable", positions?.reduce((sum, position) => sum + position.claimable, 0n)],
    ["portfolio-cap", positions?.reduce((sum, position) => sum + position.cap, 0n)],
    ["wallet-invested", positions?.reduce((sum, position) => sum + position.issueCost, 0n)],
    ["wallet-claimable", positions?.reduce((sum, position) => sum + position.claimable, 0n)],
  ] as const) element(id).textContent = connected && metric !== undefined ? formatAsset(metric) + " tUSDCx" : "—";

  if (!positions?.length) {
    list.textContent = !connected ? "Connect a wallet to see your positions."
      : positions ? "You have no open positions." : "Positions could not be loaded.";
    return;
  }
  for (const position of positions) {
    const card = document.createElement("article");
    card.className = "note-card";
    card.dataset.position = position.noteId;
    const front = document.createElement("div");
    front.className = "note-front";
    const header = document.createElement("header");
    header.className = "note-company";
    const title = document.createElement("h3");
    title.textContent = position.title;
    const badge = document.createElement("span");
    badge.className = `badge badge-${position.tone}`;
    badge.textContent = position.status;
    header.append(title, badge);
    const financials = document.createElement("div");
    financials.className = "note-status";
    const label = document.createElement("p");
    label.className = "financial-label";
    label.textContent = "Cost at issue";
    const value = document.createElement("p");
    value.className = "metric";
    value.textContent = formatAsset(position.issueCost) + " tUSDCx";
    const units = document.createElement("p");
    units.className = "muted";
    units.textContent = `${position.units} ${position.units === 1n ? "unit" : "units"}`;
    const terms = document.createElement("dl");
    terms.className = "investor-terms";
    renderTerms(terms, [
      ["Repayment cap", formatAsset(position.cap) + " tUSDCx"],
      ["Claimable", formatAsset(position.claimable) + " tUSDCx"],
    ]);
    financials.append(label, value, units, progressMeter(position.progress), terms);
    front.append(header, financials);
    const link = document.createElement("a");
    link.href = "#notes-title";
    link.textContent = "View note and actions";
    link.addEventListener("click", () => {
      const filter = document.querySelector<HTMLSelectElement>("#note-filter")!;
      filter.value = "all";
      filter.dispatchEvent(new Event("change"));
      requestAnimationFrame(() => {
        const note = document.getElementById(`note-${position.noteId}`);
        note?.scrollIntoView({ block: "nearest" });
        note?.querySelector<HTMLButtonElement>(".note-flip-toggle, [data-view-note]")?.focus({ preventScroll: true });
      });
    });
    const actions = document.createElement("div");
    actions.className = "note-details note-card-controls";
    actions.append(link);
    card.append(front, actions);
    list.append(card);
    if (focus === position.noteId) link.focus({ preventScroll: true });
  }
}

export function makeInvestmentReview() {
  const dialog = document.querySelector<HTMLDialogElement>("#invest-dialog")!;
  const form = document.querySelector<HTMLFormElement>("#invest-review")!;
  let submit: (() => void) | undefined;
  element("invest-cancel").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) submit = undefined; });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const action = submit;
    submit = undefined;
    dialog.close();
    action?.();
  });
  return (terms: ReadonlyArray<readonly [string, string]>, confirm: () => void) => {
    form.reset();
    renderTerms(element("invest-terms"), terms);
    submit = confirm;
    dialog.showModal();
  };
}


type Terms = ReadonlyArray<readonly [string, string]>;

function renderTerms(list: HTMLElement, terms: Terms) {
  list.replaceChildren();
  for (const [label, value] of terms) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const definition = document.createElement("dd");
    term.textContent = label;
    definition.textContent = value;
    row.append(term, definition);
    list.append(row);
  }
}

export function showNoteDetails(title: string, description: string, terms: Terms, progress: NoteProgress, source: HTMLElement, repayment: (amount: bigint) => bigint, invest?: () => void, unavailable?: string) {
  element("note-dialog-title").textContent = title;
  const noteId = terms.find(([label]) => label === "Note ID")?.[1];
  element("note-detail-reference").textContent = noteId ? `Note ${noteId.slice(0, 12)}…` : "Note details";
  const summary = element("note-dialog-description");
  summary.textContent = description;
  summary.hidden = !description;
  element("note-dialog-progress").replaceChildren(progressMeter(progress));
  const badge = source.closest(".note-card")?.querySelector(".note-company .badge");
  const status = element("note-detail-status");
  status.className = badge?.className ?? "badge";
  status.textContent = badge?.textContent ?? terms.find(([label]) => label === "Status")?.[1] ?? "";
  const format = (value: bigint) => formatAsset(value) + " tUSDCx";
  const reference = 1_000_000_000n;
  element("note-detail-repayment").textContent = format(repayment(reference));
  element("note-detail-current").textContent = format(progress.current);
  element("note-detail-target").textContent = "of " + format(progress.target);
  const estimate = element("note-detail-estimate");
  const options = Array.from(element("note-detail-amounts").querySelectorAll<HTMLButtonElement>("button"));
  for (const option of options) {
    option.onclick = () => {
      for (const other of options) other.setAttribute("aria-pressed", String(other === option));
      const principal = BigInt(option.value) * 1_000_000n;
      const cap = repayment(principal);
      estimate.textContent = format(cap);
      const invested = element("note-estimate-invested") as HTMLMeterElement;
      const maximum = element("note-estimate-cap") as HTMLMeterElement;
      invested.max = maximum.max = Number(cap > principal ? cap : principal);
      invested.value = Number(principal);
      maximum.value = Number(cap);
    };
  }
  (element("note-detail-amounts").querySelector('button[value="1000"]') as HTMLButtonElement).click();
  (element("note-detail-terms") as HTMLDetailsElement).open = false;
  renderTerms(element("note-dialog-terms"), terms.filter(([label]) => label !== "Note ID" && label !== "Vault"));
  renderTerms(element("note-dialog-chain"), terms.filter(([label]) => label === "Note ID" || label === "Vault"));
  const dialog = document.querySelector<HTMLDialogElement>("#note-dialog")!;
  element("note-invest-footer").hidden = !invest;
  const button = element("note-invest") as HTMLButtonElement;
  const message = element("note-invest-availability");
  button.disabled = Boolean(unavailable);
  button.onclick = invest ? () => invest() : null;
  message.textContent = unavailable ?? "";
  message.hidden = !unavailable;
  dialog.showModal();
  dialog.scrollTop = 0;
  element("note-detail-reference").focus({ preventScroll: true });
}
