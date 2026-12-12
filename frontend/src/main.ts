// Minimal Meridian UI: connect a CIP-30 wallet, mint test tUSDCx, create a
// note, buy, close, deposit revenue, claim, pull the reserve. Every action uses
// the same builders as the off-chain library and the e2e test.

import { formatAsset, makeInvestmentReview, renderPositions, showNoteDetails } from "./investor";
import { percent, renderOverview } from "./dashboard";
import { appendActivity, setupWorkspace } from "./workspace";
import deploymentJson from "../../off-chain/deployment.preprod.json?raw";
import {
  BlockfrostProvider,
  BrowserWallet,
  buyParts113,
  capOf,
  claimParts113,
  ctx113,
  type Ctx113,
  closeFundingParts,
  createNoteParts,
  decodeAllowlist,
  depositParts,
  deserializeAddress,
  fetchCompany,
  findAllowlist,
  findHoldings,
  findPledges,
  noteStatus as protocolNoteStatus,
  releaseParts,
  seizeParts,
  findReserve,
  findSettings,
  findTreasury,
  KoiosProvider,
  listVaults,
  mintTestStableParts,
  parseDeployment,
  pendingPayout,
  pullReserveParts,
  refundParts113,
  setAllowlist,
  transferParts113,
  slotStart,
  TEST_STABLE_NAME,
  testStablePolicy,
  TxBuilder,
  type VaultDatum,
} from "../../off-chain/src/browser.ts";

type PartEntry = ReturnType<typeof buyParts113>;

const { dep } = parseDeployment(deploymentJson);
const env = import.meta.env;
const hostedProvider = new BlockfrostProvider(`${location.origin}/api/blockfrost`);
const directProject = env.VITE_BLOCKFROST_PROJECT_ID?.trim();
const demeterKey = env.VITE_DEMETER_BLOCKFROST_KEY?.trim();
const koiosToken = env.VITE_KOIOS_TOKEN?.trim();
const configured = directProject
  ? (directProject.startsWith("preprod") ? new BlockfrostProvider(directProject) : undefined)
  : demeterKey
    ? new BlockfrostProvider(`https://${demeterKey}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`)
    : koiosToken
      ? new KoiosProvider("preprod", koiosToken)
      : env.PROD ? hostedProvider : undefined;
setupWorkspace(dep.settings.issueFeeBps);
const reviewInvestment = makeInvestmentReview();
const provider = configured ?? hostedProvider;
const builder = new TxBuilder({ network: "preprod", provider });

const $ = (id: string) => document.getElementById(id)!;
const USD = 1_000_000n; // 6 decimals
const usd = (n: bigint) => `$${(Number(n) / 1e6).toLocaleString("en-US")}`;
function log(msg: string, friendly?: string, amount?: string) {
  const date = new Date();
  appendActivity(msg, date, amount);
  $("latest-operation").parentElement!.hidden = false;
  const transaction = /^(.*): (submitted|confirmed|failed on-chain) (https:\/\/preprod\.cardanoscan\.io\/transaction\/[a-f0-9]{64})\b/i.exec(msg);
  $("latest-operation").textContent = friendly ?? (transaction
    ? `${transaction[1]} ${transaction[2]}.${transaction[2] === "submitted" ? " Refresh to check confirmation." : ""}` : msg);
  const link = $("operation-link") as HTMLAnchorElement;
  link.hidden = !transaction;
  if (transaction) link.href = transaction[3];
  else link.removeAttribute("href");
  const entry = document.createElement("span");
  entry.textContent = `${date.toLocaleTimeString()}  ${msg}\n`;
  if (msg.includes(": submitted ")) entry.className = "log-submitted";
  if (msg.includes(": ✗ ")) entry.className = "log-error";
  $("log").prepend(entry);
}

let wallet: BrowserWallet | undefined;
let me = { address: "", pkh: "" };

// ---------------------------------------------------------------- wallet

const installed = (BrowserWallet.getInstalledWallets?.() ?? []) as { id: string; name: string }[];
const walletOptions = $("wallets");
let connectedWalletId: string | undefined;
let connectingWallet = false;
let operationPending = false;
let operationSubmitted = false;
let refreshing = false;
let providerAvailable = false;
let walletSessionValid = false;
let buyerEligible = false;
let balances: { stable: bigint; ada: bigint } | undefined;
let submittedTx: { label: string; hash: string; link: string; amount?: string } | undefined;

class WalletStateError extends Error {}

function diagnostic(error: unknown) {
  let detail = error instanceof Error ? error.message : String(error);
  for (const secret of [directProject, demeterKey, koiosToken]) {
    if (secret) detail = detail.replaceAll(secret, "[redacted]");
  }
  return detail;
}

function walletError(error: unknown, fallback: string) {
  if (error instanceof WalletStateError) return error.message;
  const detail = diagnostic(error);
  if (/account.{0,20}chang|session.{0,20}expir|not enabled/i.test(detail)) {
    return "Your wallet session changed or expired. Disconnect and connect again.";
  }
  if (/reject|declin|cancel|refus|denied/i.test(detail)) {
    return "The wallet request was declined. Try again and approve it in the extension.";
  }
  if (/insufficient|no utxo|not enough/i.test(detail)) {
    return "Your wallet has insufficient funds. Check your tUSDCx and test ADA balances.";
  }
  if (/HTTP (404|429|5\d\d)|protocol parameters|failed to fetch/i.test(detail)) {
    return "Cardano Preprod is unavailable. Refresh and try again.";
  }
  return fallback;
}

async function readWalletAddress(connected: BrowserWallet) {
  if (await connected.getNetworkId() !== 0) {
    throw new WalletStateError("Wrong network. Switch your wallet to Cardano Preprod and reconnect.");
  }
  const address = await connected.getChangeAddress();
  if (!address.startsWith("addr_test1")) {
    throw new WalletStateError("The wallet did not return a testnet payment address. Switch to Preprod and reconnect.");
  }
  return address;
}

async function assertCurrentWallet(connected: BrowserWallet) {
  const address = await readWalletAddress(connected);
  if (connected !== wallet || address !== me.address) {
    throw new WalletStateError("The wallet account changed. Disconnect and connect the intended account.");
  }
}

function renderWalletSession(message: string) {
  $("me").textContent = message;
  $("wallet-session-actions").hidden = !wallet;
  $("wallet-assets").hidden = !wallet;
  $("preprod-tools").hidden = !wallet;
  $("wallet-receive").hidden = !walletSessionValid;
  $("wallet-address").textContent = walletSessionValid ? me.address : "";
  $("wallet-copy-status").textContent = "";
  for (const option of walletButtons) {
    option.button.textContent = option.id === connectedWalletId ? `${option.name} connected` : `Connect ${option.name}`;
  }
}

async function checkProvider() {
  $("provider-status").textContent = "Checking Cardano Preprod…";
  providerAvailable = false;
  $("provider-refresh").hidden = true;
  if (!configured) {
    $("provider-status").textContent = "Preprod provider not configured. Use a Preprod project ID or a configured hosted preview.";
    return;
  }
  try {
    const params = await provider.fetchProtocolParameters();
    if (!Number.isFinite(params.minFeeA) || !Number.isFinite(params.maxTxSize) || params.maxTxSize <= 0) {
      throw new Error("Invalid protocol parameters.");
    }
    providerAvailable = true;
    $("provider-status").textContent = "Cardano Preprod · provider available";
  } catch (error) {
    $("provider-status").textContent = "Preprod provider unavailable. Refresh to retry.";
    $("provider-refresh").hidden = false;
    console.warn("Preprod protocol parameters:", diagnostic(error));
  }
}

async function checkSubmittedTransaction() {
  const transaction = submittedTx;
  if (!transaction) return;
  try {
    const info = await provider.fetchTxInfo(transaction.hash);
    if (info.hash !== transaction.hash || !info.block) return;
    submittedTx = undefined;
    const status = info.validContract === false ? "failed on-chain" : "confirmed";
    log(`${transaction.label}: ${status} ${transaction.link}`, undefined, transaction.amount);
  } catch (error) {
    console.debug("Transaction not yet verified:", diagnostic(error));
  }
}

const walletButtons = installed.map(({ id, name }) => {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.wallet = id;
  button.textContent = `Connect ${name}`;
  button.addEventListener("click", async () => {
    if (connectingWallet || operationPending || refreshing) return;
    connectingWallet = true;
    $("me").textContent = `Connecting to ${name}…`;
    updateActionButtons();
    try {
      const connected = await BrowserWallet.enable(id);
      const address = await readWalletAddress(connected);
      const pkh = deserializeAddress(address).pubKeyHash;
      wallet = connected;
      connectedWalletId = id;
      me = { address, pkh };
      balances = undefined;
      walletSessionValid = false;
      buyerEligible = false;
      renderWalletSession(`${name} connected. Select Cardano Preprod in your extension.`);
      await refresh();
      await refreshKyc();
    } catch (error) {
      const message = walletError(error, "Could not connect. Unlock the wallet extension and try again.");
      log(`Connect wallet: ✗ ${diagnostic(error)}`, message);
      renderWalletSession(wallet ? `${message} Your previous wallet is still connected.` : message);
    } finally {
      connectingWallet = false;
      updateActionButtons();
    }
  });
  return { id, name, button };
});
if (walletButtons.length) walletOptions.replaceChildren(...walletButtons.map(({ button }) => button));
else walletOptions.textContent = "No Cardano wallet detected. Open Meridian in a browser with Lace or Eternl enabled.";

$("provider-refresh").addEventListener("click", () => { void refreshWorkspace(); });
$("wallet-refresh").addEventListener("click", () => { void refreshWorkspace(); });
$("wallet-disconnect").addEventListener("click", () => {
  if (connectingWallet || operationPending || refreshing) return;
  wallet = undefined;
  connectedWalletId = undefined;
  me = { address: "", pkh: "" };
  balances = undefined;
  walletSessionValid = false;
  buyerEligible = false;
  $("wallet-available").textContent = "—";
  $("wallet-stable").textContent = "—";
  $("wallet-ada").textContent = "—";
  $("kyc").textContent = "Connect a wallet to see your status.";
  $("kyc-self").hidden = true;
  renderWalletSession("Disconnected from Meridian.");
  renderPositions(false);
  void refreshWorkspace();
});
$("wallet-copy").addEventListener("click", async () => {
  const address = me.address;
  if (!address) return;
  try {
    await navigator.clipboard.writeText(address);
    if (me.address === address) $("wallet-copy-status").textContent = "Address copied.";
  } catch {
    if (me.address === address) $("wallet-copy-status").textContent = "Select the address above to copy it.";
  }
});

// Keep the lock across note-list replacement and wallet confirmation prompts.
function updateActionButtons() {
  const busy = connectingWallet || operationPending || refreshing;
  const blocked = !wallet || !walletSessionValid || !providerAvailable || busy || operationSubmitted || Boolean(submittedTx);
  document.querySelectorAll<HTMLButtonElement>("#mint, #create, #kyc-add, #kyc-self, #notes button[data-action], #invest-review button[type=submit]")
    .forEach(button => {
      button.disabled = blocked || ((button.dataset.action === "buy" || button.closest("#invest-review") !== null) && !buyerEligible);
    });
  ($("refresh") as HTMLButtonElement).disabled = busy;
  ($("provider-refresh") as HTMLButtonElement).disabled = busy;
  for (const id of ["wallet-refresh", "wallet-disconnect", "wallet-copy"]) {
    ($(id) as HTMLButtonElement).disabled = !wallet || busy || (id === "wallet-copy" && !walletSessionValid);
  }
  for (const option of walletButtons) {
    option.button.disabled = busy || option.id === connectedWalletId;
  }
}

function beginOperation() {
  if (!wallet || !walletSessionValid || !providerAvailable || connectingWallet || operationPending || operationSubmitted || submittedTx || refreshing) return false;
  operationPending = true;
  updateActionButtons();
  return true;
}

function endOperation() {
  operationPending = false;
  updateActionButtons();
}

/** Build with the connected wallet as payer, sign in the wallet, submit. */
async function send(label: string, parts: () => Promise<PartEntry> | PartEntry, amount?: string | (() => string | undefined)) {
  const connected = wallet;
  if (!connected) return log("Connect a wallet first.");
  if (!beginOperation()) return;
  try {
    await assertCurrentWallet(connected);
    if (balances?.ada === 0n) throw new WalletStateError("No test ADA available for network fees. Fund this Preprod wallet and refresh.");
    log(`${label}: building…`);
    const built = await builder.build(await parts(), { payer: connected as never });
    await assertCurrentWallet(connected);
    await built.sign();
    await assertCurrentWallet(connected);
    await built.submit();
    const link = `https://preprod.cardanoscan.io/transaction/${built.txHash}`;
    const submittedAmount = typeof amount === "function" ? amount() : amount;
    submittedTx = { label, hash: built.txHash, link, amount: submittedAmount };
    log(`${label}: submitted ${link}`, undefined, submittedAmount);
  } catch (error) {
    log(`${label}: ✗ ${diagnostic(error)}`, walletError(error, `${label} could not be completed. Check Activity for details.`));
  } finally {
    endOperation();
  }
}

// ---------------------------------------------------------------- actions

$("mint").addEventListener("click", () =>
  send("Mint tUSDCx", () => mintTestStableParts(me.address, 10_000n * USD), "10,000 tUSDCx"),
);

$("create").addEventListener("click", () => {
  const num = (id: string) => Number(($(id) as HTMLInputElement).value);
  send("Create note", async () => {
    // Any UTxO of the wallet works as the one-shot seed; prefer a pure-ADA one.
    const utxos = await wallet!.getUtxos();
    const seed = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
    if (!seed) throw new Error("The wallet has no UTxOs on preprod.");
    const now = Date.now();
    return createNoteParts({
      dep,
      seed,
      validFrom: slotStart(builder, now - 60_000),
      terms: {
        issuer: me.pkh,
        stablePolicy: testStablePolicy(),
        stableName: TEST_STABLE_NAME,
        unitPrice: BigInt(Math.round(num("price") * 1e6)),
        maxUnits: BigInt(num("max")),
        capBps: BigInt(Math.round(num("cap") * 10_000)),
        reserveBps: BigInt(Math.round(num("reserve") * 100)),
        maturity: now + num("maturity") * 60_000,
        recovery: now + 2 * num("maturity") * 60_000,
        fundingDeadline: now + num("window") * 60_000,
      },
      ...(num("collateral") > 0
        ? { collateral: { [testStablePolicy() + TEST_STABLE_NAME]: BigInt(Math.round(num("collateral") * 1e6)) } }
        : {}),
      company: {
        name: ($("c-name") as HTMLInputElement).value,
        sector: ($("c-sector") as HTMLInputElement).value,
        revenue: ($("c-revenue") as HTMLInputElement).value,
        description: ($("c-desc") as HTMLInputElement).value,
      },
    }).parts;
  });
});

// Note units are CIP-113 programmable tokens: holdings live at the programmable
// logic base under the owner's key; every move goes through the registry.
let c113: Promise<Ctx113> | undefined;
const units113 = () => (c113 ??= ctx113(provider, dep));
const refs = async () => ({ settingsUtxo: await findSettings(provider, dep), allowlistUtxo: await findAllowlist(provider, dep) });
const holdingsOf = async (noteId: string, pkh: string) => {
  const c = await units113();
  return findHoldings(provider, c.core, c.mod, noteId, pkh);
};

async function vaultOf(noteId: string) {
  const v = (await listVaults(provider, dep)).find((x) => x.datum.noteId === noteId);
  if (!v) throw new Error("Vault not found (refresh).");
  return v;
}

function act(noteId: string, action: string, input?: string, investmentAmount?: string) {
  switch (action) {
    case "buy":
      if (!buyerEligible) return;
      return send("Buy", async () => {
        const v = await vaultOf(noteId);
        return buyParts113({
          ...(await units113()), vaultUtxo: v.utxo, vault: v.datum, units: BigInt(input ?? "1"), owner: me.pkh, ...(await refs()),
        });
      }, investmentAmount);
    case "close":
      return send("Close funding", async () => {
        const v = await vaultOf(noteId);
        return closeFundingParts({
          dep, vaultUtxo: v.utxo, vault: v.datum, settings: dep.settings,
          settingsUtxo: await findSettings(provider, dep), treasuryUtxo: await findTreasury(provider, dep),
          validFrom: slotStart(builder, Date.now() - 60_000),
        });
      });
    case "deposit":
      return send("Deposit revenue", async () => {
        const amount = BigInt(Math.round(Number(input ?? "0") * 1e6));
        const v = await vaultOf(noteId);
        return depositParts({
          dep, vaultUtxo: v.utxo, vault: v.datum, amount, settings: dep.settings,
          settingsUtxo: await findSettings(provider, dep), treasuryUtxo: await findTreasury(provider, dep),
        });
      });
    case "claim": {
      let claimAmount: string | undefined;
      return send("Claim", async () => {
        const v = await vaultOf(noteId);
        const [pos] = (await holdingsOf(noteId, me.pkh)).filter((p) => pendingPayout(p.datum, v.datum) > 0n);
        if (!pos) throw new Error("Nothing to claim.");
        claimAmount = formatAsset(pendingPayout(pos.datum, v.datum)) + " tUSDCx";
        return claimParts113({
          ...(await units113()), vaultUtxo: v.utxo, vault: v.datum, holding: pos.utxo, position: pos.datum,
          ownerAddress: me.address, ...(await refs()),
        }).parts;
      }, () => claimAmount);
    }
    case "refund":
      return send("Refund", async () => {
        const v = await vaultOf(noteId);
        const [pos] = await holdingsOf(noteId, me.pkh);
        if (!pos) throw new Error("You hold no units of this note.");
        return refundParts113({
          ...(await units113()), vaultUtxo: v.utxo, vault: v.datum, holding: pos.utxo, position: pos.datum,
          ownerAddress: me.address, validFrom: slotStart(builder, Date.now() - 60_000), ...(await refs()),
        });
      });
    case "transfer":
      return send("Transfer units", async () => {
        const [units, address] = (input ?? "").split("|");
        const to = deserializeAddress(address.trim()).pubKeyHash;
        const [pos] = (await holdingsOf(noteId, me.pkh)).sort((a, b) => Number(b.datum.units - a.datum.units));
        if (!pos) throw new Error("You hold no units of this note.");
        return transferParts113({
          ...(await units113()), holding: pos.utxo, position: pos.datum, units: BigInt(units), to, ...(await refs()),
        });
      });
    case "release":
      return send("Release collateral", async () => {
        const v = await vaultOf(noteId);
        const [pledge] = await findPledges(provider, dep, noteId);
        if (!pledge) throw new Error("No collateral pledged.");
        return releaseParts({
          dep, pledgeUtxo: pledge, vaultUtxo: v.utxo, vault: v.datum, issuerAddress: me.address,
          validFrom: slotStart(builder, Date.now() - 60_000),
        });
      });
    case "seize":
      return send("Seize collateral (default)", async () => {
        const v = await vaultOf(noteId);
        const [pledge] = await findPledges(provider, dep, noteId);
        if (!pledge) throw new Error("No collateral pledged.");
        return seizeParts({
          dep, pledgeUtxo: pledge, vaultUtxo: v.utxo, settingsUtxo: await findSettings(provider, dep),
          treasuryUtxo: await findTreasury(provider, dep), validFrom: slotStart(builder, Date.now() - 60_000),
        });
      });
    case "pull":
      return send("Pull reserve", async () => {
        const v = await vaultOf(noteId);
        const reserve = await findReserve(provider, dep, noteId);
        if (!reserve) throw new Error("No reserve left.");
        return pullReserveParts({ dep, vaultUtxo: v.utxo, vault: v.datum, vestingUtxo: reserve, settingsUtxo: await findSettings(provider, dep), validFrom: slotStart(builder, Date.now() - 60_000) }).parts;
      });
  }
}

// ---------------------------------------------------------------- notes

function noteProgress(label: string, value: bigint, total: bigint) {
  if (total <= 0n) return "";
  const progress = percent(value, total);
  return `<div class="note-progress"><progress aria-label="${label}" max="100" value="${progress}"></progress><span>${progress}%</span></div>`;
}

const noteBadges: Record<ReturnType<typeof protocolNoteStatus>, { label: string; tone: string }> = {
  funding: { label: "Funding", tone: "funding" },
  refundable: { label: "Funding expired", tone: "expired" },
  repaying: { label: "Repaying", tone: "active" },
  repaid: { label: "Repaid", tone: "active" },
  late: { label: "Late", tone: "expired" },
  default: { label: "Default", tone: "expired" },
};

function noteBadge(status: ReturnType<typeof protocolNoteStatus>) {
  const { label, tone } = noteBadges[status];
  return `<span class="badge badge-${tone}">${label}</span>`;
}

function noteStatus(v: VaultDatum) {
  if (v.stage.kind === "funding") {
    return `<p class="financial-label">Funding</p>
      <p class="metric">${usd(v.sold * v.terms.unitPrice)} <span class="metric-target">of ${usd(v.terms.maxUnits * v.terms.unitPrice)}</span></p>
      ${noteProgress("Funding progress", v.sold, v.terms.maxUnits)}
      <p class="muted">${v.sold} of ${v.terms.maxUnits} units sold · ${Date.now() > v.terms.fundingDeadline ? "Funding closed" : `Closes ${new Date(v.terms.fundingDeadline).toLocaleString()}`}</p>`;
  }
  const cap = capOf(v.terms, v.stage.raised);
  return `<p class="financial-label">Repaid</p>
    <p class="metric">${usd(v.stage.paid)} <span class="metric-target">/ ${usd(cap)}</span></p>
    ${noteProgress("Repayment progress", v.stage.paid, cap)}
    <p class="note-raised"><span class="financial-label">Raised</span> <strong>${usd(v.stage.raised)}</strong></p>`;
}

function escapeText(value: string) {
  const element = document.createElement("span");
  element.textContent = value;
  return element.innerHTML;
}

function collateralText(pledges: { output: { amount: { unit: string; quantity: string }[] } }[], html = true) {
  const stable = testStablePolicy() + TEST_STABLE_NAME;
  const total = pledges.flatMap((p) => p.output.amount).filter((a) => a.unit === stable).reduce((s, a) => s + BigInt(a.quantity), 0n);
  // Other pledged assets (e.g. tokenized vehicles) by their readable token name.
  const named = new Map<string, bigint>();
  for (const a of pledges.flatMap((p) => p.output.amount)) {
    if (a.unit === stable || a.unit === "lovelace") continue;
    const hex = a.unit.slice(56);
    const name = /^([0-9a-f]{2})*$/.test(hex) && hex
      ? new TextDecoder().decode(Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)))
      : "token";
    named.set(name, (named.get(name) ?? 0n) + BigInt(a.quantity));
  }
  const parts = [total > 0n ? usd(total) : "", ...Array.from(named, ([n, q]) => `${q} × ${html ? escapeText(n) : n}`)].filter(Boolean);
  return pledges.length ? `Collateral: ${parts.join(" + ") || "ADA only"}` : "No collateral";
}

async function refreshWalletAssets() {
  const connected = wallet;
  if (!connected) return;
  $("wallet-assets").hidden = false;
  $("wallet-available").textContent = "Loading…";
  const stableUnit = testStablePolicy() + TEST_STABLE_NAME;
  try {
    await assertCurrentWallet(connected);
    const utxos = await connected.getUtxos();
    if (connected !== wallet) return;
    const assets = utxos.flatMap(utxo => utxo.output.amount);
    const balanceOf = (unit: string) => assets.filter(asset => asset.unit === unit)
      .reduce((sum, asset) => sum + BigInt(asset.quantity), 0n);
    balances = { stable: balanceOf(stableUnit), ada: balanceOf("lovelace") };
    walletSessionValid = true;
    $("wallet-address").textContent = me.address;
    $("wallet-receive").hidden = false;
    const name = walletButtons.find(option => option.id === connectedWalletId)?.name ?? "Wallet";
    $("me").textContent = `${name} connected. Select Cardano Preprod in your extension.`;
    $("wallet-ada").textContent = formatAsset(balances.ada);
    $("wallet-stable").textContent = formatAsset(balances.stable);
    $("wallet-available").textContent = formatAsset(balances.stable) + " tUSDCx";
  } catch (error) {
    if (connected !== wallet) return;
    balances = undefined;
    walletSessionValid = false;
    $("wallet-receive").hidden = true;
    $("wallet-address").textContent = "";
    $("me").textContent = walletError(error, "Could not read wallet balances. Unlock your wallet and refresh.");
    console.warn("Wallet balances:", diagnostic(error));
    $("wallet-available").textContent = "Unavailable";
    for (const id of ["wallet-ada", "wallet-stable"]) $(id).textContent = "Unavailable";
  }
}

function filterNotes() {
  const status = ($("note-filter") as HTMLSelectElement).value;
  const cards = $("notes").querySelectorAll<HTMLElement>("[data-note-status]");
  cards.forEach(card => {
    card.hidden = status === "closing"
      ? card.dataset.noteStatus !== "funding" || Number(card.dataset.fundingDeadline) > Date.now() + 10 * 86_400_000
      : status !== "all" && card.dataset.noteStatus !== status;
  });
  $("notes-filter-empty").hidden = !cards.length || Array.from(cards).some(card => !card.hidden);
}

$("note-filter").addEventListener("change", filterNotes);

async function refresh() {
  await refreshWalletAssets();
  $("notes-filter-empty").hidden = true;
  $("notes").setAttribute("aria-busy", "true");
  document.getElementById("financial-overview")?.setAttribute("aria-busy", "true");
  try {
    if (!providerAvailable) throw new Error("Preprod provider unavailable");
    const vaults = await listVaults(provider, dep);
    const names = new Map<string, string>(); // issuer key → company name, for the overview
    const cards = await Promise.all(vaults.map(async ({ datum: v }) => {
      const mine = walletSessionValid && me.pkh ? await holdingsOf(v.noteId, me.pkh) : [];
      const units = mine.reduce((s, p) => s + p.datum.units, 0n);
      const pending = mine.reduce((s, p) => s + pendingPayout(p.datum, v), 0n);
      const isIssuer = me.pkh === v.terms.issuer;
      const btn = (action: string, label: string, input?: string) =>
        `<button class="${action === "buy" || action === "claim" ? "" : "button-secondary"}" data-note="${v.noteId}" data-action="${action}"${input ? ` data-input="${input}"` : ""}>${label}</button>`;
      const status = protocolNoteStatus(v);
      const expired = status === "refundable";
      const actions = !me.pkh ? "" : v.stage.kind === "funding"
        ? expired
          ? `<p class="muted">Funding window closed without closing the raise.</p>${units > 0n ? btn("refund", `Refund ${usd(units * v.terms.unitPrice)}`) : ""}`
          : `<div class="action-fields">
              <label class="field">Units to buy<input id="u-${v.noteId}" value="1" inputmode="numeric" /></label>
              <div class="button-group workspace-filters" role="group" aria-label="Units to buy">
                ${[1n, 5n, 10n].filter(units => units <= v.terms.maxUnits - v.sold).map(units =>
                  `<button type="button" class="button-secondary" data-unit-preset="${units}">${units} ${units === 1n ? "unit" : "units"}</button>`).join("")}
              </div>
              <div class="button-group">${btn("buy", `Buy units (${usd(v.terms.unitPrice)} each)`, "u")}${isIssuer && v.sold > 0n ? btn("close", "Close funding") : ""}</div>
            </div>`
        : `<div class="action-fields">
            <label class="field">Revenue ($)<input id="d-${v.noteId}" value="1000" inputmode="decimal" /></label>
            <div class="button-group">${btn("deposit", "Deposit revenue ($)", "d")}${btn("pull", "Pull reserve")}${pending > 0n ? btn("claim", `Claim ${usd(pending)}`) : ""}</div>
          </div>`;
      const pledges = await findPledges(provider, dep, v.noteId);
      const collateralButtons = pledges.length === 0 ? "" :
        (isIssuer && (status === "repaid" || status === "refundable") ? btn("release", "Release collateral") : "") +
        (status === "default" ? btn("seize", "Seize collateral → trustee") : "");
      const company = await fetchCompany(provider as never, dep, v.noteId);
      if (company) names.set(v.terms.issuer, company.name);
      const shortId = `${v.noteId.slice(0, 12)}…`;
      const who = company
        ? `<h3>${escapeText(company.name)}</h3>
           <p class="muted">${escapeText(company.sector)} · ${escapeText(company.revenue)}</p>
           <p class="note-description">${escapeText(company.description)}</p>
           <code>${shortId}</code>`
        : `<h3><code>${shortId}</code></h3>`;
      const holdings = units > 0n
        ? `<div class="note-section">
            <h4>You hold <strong>${units} units</strong></h4>
            <details class="transfer-details">
              <summary>Transfer units</summary>
              <div class="action-fields">
                <label class="field">Units to transfer<input id="tu-${v.noteId}" value="1" inputmode="numeric" /></label>
                <label class="field field-grow">Recipient address<input id="ta-${v.noteId}" placeholder="addr_test1…" /></label>
                ${btn("transfer", "Transfer", "t")}
              </div>
            </details>
          </div>`
        : "";
      const hasActions = Boolean(holdings || actions || collateralButtons);
      const progress = v.stage.kind === "active"
        ? { label: "Note repayment", current: v.stage.paid, target: capOf(v.terms, v.stage.raised) }
        : { label: "Note funding", current: v.sold * v.terms.unitPrice, target: v.terms.maxUnits * v.terms.unitPrice };
      const position = { progress, cap: capOf(v.terms, units * v.terms.unitPrice), noteId: v.noteId, title: company?.name ?? shortId, units,
        issueCost: units * v.terms.unitPrice, claimable: pending, status: noteBadges[status].label, tone: noteBadges[status].tone };
      const html = `<article class="note-card" id="note-${v.noteId}" data-note-status="${status}" data-funding-deadline="${v.terms.fundingDeadline}">
        <div class="note-faces">
          <div class="note-front">
            <header class="note-company"><div>${who}${isIssuer ? '<p class="muted">You issued this note.</p>' : ""}</div>${noteBadge(status)}</header>
            <div class="note-status">${noteStatus(v)}
              ${pending > 0n && v.stage.kind !== "funding" ? `<p class="note-raised claimable"><span class="financial-label">Ready to claim</span> <strong>${usd(pending)}</strong></p>` : ""}
              <dl class="note-terms">
                <div><dt>Cap</dt><dd>${Number(v.terms.capBps) / 10_000}×</dd></div>
                <div><dt>Reserve</dt><dd>${Number(v.terms.reserveBps) / 100}%</dd></div>
              </dl>
              <p class="muted note-collateral">${collateralText(pledges)}</p>
            </div>
          </div>
          ${hasActions ? `<div class="note-back" id="note-actions-${v.noteId}" inert>
            <div class="note-action-panel">
              ${actions ? `<div class="note-section">${actions}</div>` : ""}
              ${collateralButtons ? `<div class="note-section button-group">${collateralButtons}</div>` : ""}
              ${holdings}
            </div>
          </div>` : ""}
        </div>
        <div class="note-details note-card-controls">
          <button class="button-secondary" type="button" data-view-note="${v.noteId}" aria-haspopup="dialog">Note details</button>
          ${hasActions ? `<button class="note-flip-toggle" type="button" aria-expanded="false" aria-controls="note-actions-${v.noteId}">Holdings and actions</button>` : ""}
        </div>
      </article>`;
      return { html, position, description: company?.description ?? "", collateral: collateralText(pledges, false) };
    }));
    if (vaults.length) {
      $("notes").innerHTML = `<div class="notes-list">${cards.map(({ html }) => html).join("")}</div>`;
    } else {
      $("notes").textContent = "No notes yet.";
    }
    filterNotes();
    renderPositions(Boolean(wallet), walletSessionValid
      ? cards.map(({ position }) => position).filter(position => position.units > 0n)
      : undefined);
    const noteData = new Map(vaults.map(({ datum }, index) => [datum.noteId, { datum, title: cards[index].position.title }]));
    $("notes").querySelectorAll<HTMLButtonElement>("button[data-view-note]").forEach(button => {
      button.addEventListener("click", () => {
        const index = vaults.findIndex(({ datum }) => datum.noteId === button.dataset.viewNote);
        if (index < 0) return;
        const { datum, utxo } = vaults[index];
        const { terms, sold, stage, noteId } = datum;
        const { position, description, collateral } = cards[index];
        const raised = stage.kind === "active" ? stage.raised : sold * terms.unitPrice;
        const target = stage.kind === "active" ? stage.raised : terms.maxUnits * terms.unitPrice;
        const canInvest = protocolNoteStatus(datum) === "funding" && sold < terms.maxUnits;
        const openInvestment = () => {
          const card = document.getElementById(`note-${noteId}`);
          const buy = card?.querySelector<HTMLButtonElement>('button[data-action="buy"]');
          if (!buy || buy.disabled) return;
          const toggle = card!.querySelector<HTMLButtonElement>(".note-flip-toggle");
          if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
          const details = $("note-dialog") as HTMLDialogElement;
          details.close();
          buy.click();
        };
        showNoteDetails(position.title, description, [
          ["Status", position.status],
          ["Units funded", `${sold} / ${terms.maxUnits}`],
          ["Price per unit", formatAsset(terms.unitPrice) + " tUSDCx"],
          ["Capital raised", formatAsset(raised) + " tUSDCx"],
          ["Repayment cap", formatAsset(capOf(terms, target)) + " tUSDCx"],
          ...(stage.kind === "active" ? [["Total note repayments", formatAsset(stage.paid) + " tUSDCx"] as const] : []),
          ["Reserve", `${Number(terms.reserveBps) / 100}%`],
          ["Collateral", collateral],
          ["Funding deadline", new Date(terms.fundingDeadline).toLocaleString()],
          ["Maturity", new Date(terms.maturity).toLocaleString()],
          ["Recovery", new Date(terms.recovery).toLocaleString()],
          ["Vault", utxo.output.address],
          ["Note ID", noteId],
        ], position.progress, button, amount => capOf(terms, amount),
        canInvest ? openInvestment : undefined,
        !walletSessionValid ? "Connect your Preprod wallet to invest."
          : !buyerEligible ? "Verify your wallet in Wallet to invest." : undefined);
      });
    });
    renderOverview(vaults.map(({ datum }) => datum), names);
    $("notes").querySelectorAll<HTMLElement>(".note-card").forEach(card => {
      const toggle = card.querySelector<HTMLButtonElement>(".note-flip-toggle");
      const front = card.querySelector<HTMLElement>(".note-front");
      const back = card.querySelector<HTMLElement>(".note-back");
      const faces = card.querySelector<HTMLElement>(".note-faces");
      if (!toggle || !front || !back || !faces) return;

      const unitsInput = card.querySelector<HTMLInputElement>('input[id^="u-"]');
      card.querySelectorAll<HTMLButtonElement>("[data-unit-preset]").forEach(button => {
        button.addEventListener("click", () => {
          if (!unitsInput) return;
          unitsInput.value = button.dataset.unitPreset!;
          unitsInput.setCustomValidity("");
        });
      });

      let turn = 0;
      const showBack = (flipped: boolean) => {
        const currentTurn = ++turn;
        if (faces.contains(document.activeElement)) toggle.focus({ preventScroll: true });
        front.inert = true;
        back.inert = true;
        card.classList.toggle("is-flipped", flipped);
        toggle.setAttribute("aria-expanded", String(flipped));
        toggle.textContent = flipped ? "Back to note" : "Holdings and actions";
        const enableFace = () => {
          if (currentTurn === turn) (flipped ? back : front).inert = false;
        };
        const transition = faces.getAnimations()[0];
        if (transition) void transition.finished.then(enableFace, enableFace);
        else enableFace();
      };
      toggle.addEventListener("click", () => {
        const flipped = !card.classList.contains("is-flipped");
        if (flipped) {
          $("notes").querySelector<HTMLButtonElement>(".is-flipped .note-flip-toggle")?.click();
        }
        showBack(flipped);
      });
      card.addEventListener("keydown", event => {
        if (event.key !== "Escape" || !card.classList.contains("is-flipped")) return;
        event.preventDefault();
        toggle.focus({ preventScroll: true });
        showBack(false);
      });
    });
    $("notes").querySelectorAll("button[data-action]").forEach((b) => {
      const el = b as HTMLButtonElement;
      el.addEventListener("click", () => {
        const prefix = el.dataset.input;
        const read = (id: string) => ($(`${id}-${el.dataset.note}`) as HTMLInputElement).value;
        const value = prefix === "t" ? `${read("tu")}|${read("ta")}` : prefix ? read(prefix) : undefined;
        const noteId = el.dataset.note!;
        const operation = el.dataset.action!;
        if (operation !== "buy") {
          act(noteId, operation, value);
          return;
        }
        const input = $(`u-${noteId}`) as HTMLInputElement;
        const units = value?.trim() ?? "";
        const { datum, title } = noteData.get(noteId)!;
        const available = datum.terms.maxUnits - datum.sold;
        if (!/^\d+$/.test(units) || BigInt(units) <= 0n || BigInt(units) > available) {
          input.setCustomValidity(`Enter a whole number between 1 and ${available}.`);
          input.reportValidity();
          return;
        }
        input.setCustomValidity("");
        const cost = BigInt(units) * datum.terms.unitPrice;
        if (balances && (cost > balances.stable || balances.ada === 0n)) {
          input.setCustomValidity(cost > balances.stable
            ? "Insufficient tUSDCx for this investment."
            : "Add test ADA to pay network fees.");
          input.reportValidity();
          return;
        }
        reviewInvestment([["Issuer", title], ["Units", units], ["Investment", formatAsset(cost) + " tUSDCx"],
          ["Repayment cap", formatAsset(capOf(datum.terms, cost)) + " tUSDCx"]],
          () => act(noteId, operation, units, formatAsset(cost) + " tUSDCx"));
      });
    });
  } catch (e) {
    $("notes").textContent = "Could not load Preprod notes. Refresh to retry.";
    if (providerAvailable) console.warn("Preprod notes:", diagnostic(e));
    renderOverview();
    renderPositions(Boolean(wallet));
  } finally {
    $("notes").setAttribute("aria-busy", "false");
    updateActionButtons();
  }
}

async function refreshKyc() {
  buyerEligible = false;
  if (!wallet || !walletSessionValid || !providerAvailable) {
    $("kyc").textContent = wallet ? "Investor verification is unavailable. Refresh to retry." : "Connect a wallet to see your status.";
    $("kyc-self").hidden = true;
    return;
  }
  try {
    const investors = decodeAllowlist(await findAllowlist(provider, dep));
    buyerEligible = investors.includes(me.pkh);
    $("kyc").textContent = !me.pkh
      ? `${investors.length} verified investors.`
      : buyerEligible
        ? `✓ Verified investor (${investors.length} on the allow-list).`
        : `Not verified: you cannot buy notes yet (${investors.length} on the allow-list).`;
    // Testnet: the hosted app plays the KYC provider (frontend/api/kyc.ts).
    ($("kyc-self") as HTMLButtonElement).hidden = !me.pkh || buyerEligible || !env.PROD;
  } catch (e) {
    $("kyc").textContent = "Investor verification is unavailable. Try refreshing.";
    ($("kyc-self") as HTMLButtonElement).hidden = true;
    console.warn("Could not read the allow-list:", diagnostic(e));
  }
}

$("kyc-add").addEventListener("click", async () => {
  if (!beginOperation()) return;
  const addr = ($("kyc-addr") as HTMLInputElement).value.trim();
  try {
    await assertCurrentWallet(wallet!);
    const pkh = deserializeAddress(addr).pubKeyHash;
    const current = decodeAllowlist(await findAllowlist(provider, dep));
    if (current.includes(pkh)) return log("Already on the allow-list.");
    log("Allow-list: proposing and applying (2 transactions, ~1-2 min)…");
    await setAllowlist({
      builder,
      provider,
      wallet: wallet as never,
      networkId: 0,
      confirm: async (h: string) => {
        for (let i = 0; i < 60; i++) {
          try { if ((await provider.fetchUTxOs(h)).length > 0) return; } catch { /* not yet */ }
          await new Promise((r) => setTimeout(r, 5_000));
        }
        throw new Error(`tx ${h} not confirmed`);
      },
    }, dep, [...current, pkh]);
    operationSubmitted = true;
    log(`Allow-list: ${addr.slice(0, 20)}… added.`);
    await refreshKyc();
  } catch (e) {
    log(`Allow-list: ✗ ${diagnostic(e)}`, walletError(e, "Could not update the allow-list. Check Activity for details."));
  } finally {
    endOperation();
  }
});

$("kyc-self").addEventListener("click", async () => {
  if (!beginOperation()) return;
  log("Testnet KYC: verifying your wallet (2 transactions, ~1-2 min)…");
  $("kyc").textContent = "Verifying… this takes a minute or two.";
  try {
    await assertCurrentWallet(wallet!);
    const res = await fetch("/api/kyc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: me.address }),
    });
    const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    operationSubmitted = true;
    log(`Testnet KYC: ${body.status === "already-verified" ? "already verified" : "verified"}.`);
  } catch (e) {
    log(`Testnet KYC: ✗ ${diagnostic(e)}`, walletError(e, "Testnet verification is unavailable. Try again after refreshing."));
  } finally {
    await refreshKyc();
    endOperation();
  }
});

async function refreshWorkspace() {
  if (connectingWallet || operationPending || refreshing) return;
  refreshing = true;
  updateActionButtons();
  try {
    await checkProvider();
    if (providerAvailable) await checkSubmittedTransaction();
    await refresh();
    await refreshKyc();
    operationSubmitted = false;
  } finally {
    refreshing = false;
    updateActionButtons();
  }
}

$("refresh").addEventListener("click", () => { void refreshWorkspace(); });
void refreshWorkspace();
