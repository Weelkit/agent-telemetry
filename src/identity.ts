/**
 * Decides who the request says it is, and whether that was proven.
 *
 * Order of authority:
 * 1. A Web Bot Auth signature we verified, bound to the operator's own hosts.
 * 2. A platform "verified" verdict from a channel a client cannot write to. The name comes from the
 *    platform; the User-Agent stays a separate claim.
 * 3. A platform "impersonation" verdict from such a channel: `mismatch`.
 * 4. User-Agent plus address list. Always runs when 1 to 3 gave no answer, so a broken or irrelevant
 *    signature can never hide a spoofed crawler.
 * 5. The User-Agent, or the signer a request names, on its own: `claimed`.
 *
 * Scores and client classes never change an identity. Disagreements are reported in `conflicts`.
 */

import { isPublicIp, type IpSnapshotMatcher } from "./cidr";
import { canVerifyIdentity } from "./edge";
import { FEEDS, findBotByName, findByPlatformName, findSigner, mapVerifiedCategory, type BotRegistryEntry, type KnownBot } from "./registry";
import type {
  AgentClass,
  EvidenceCode,
  Identity,
  IdentityConflict,
  SignatureEvidence,
  TrustedPlatformContext,
  WebBotAuthCheckResult,
} from "./types";

export interface IdentityResolution {
  identity: Identity | null;
  uaClaim?: string;
  conflicts: IdentityConflict[];
  signature: SignatureEvidence | null;
  /** Evidence and one summary line for each of the three identity rules. */
  platform: { summary: string; evidence: EvidenceCode[] };
  signed: { summary: string; evidence: EvidenceCode[] };
  declared: { summary: string; evidence: EvidenceCode[] };
}

interface AddressCheck {
  status: Identity["status"];
  check: Identity["edgeCheck"];
  evidence: EvidenceCode;
}

const notRun = (evidence: EvidenceCode): AddressCheck => ({ status: "claimed", check: { method: "none", result: "not_run" }, evidence });

/** Can somebody holding the client address check this name? */
const isVerifiable = (bot: KnownBot | null): boolean => Boolean(bot && (bot.feedId || bot.rdnsSuffixes?.length));

/** Compares the claimed bot's published address list with the client address. */
function checkAddress(bot: BotRegistryEntry, platform: TrustedPlatformContext, matcher: IpSnapshotMatcher, nowMs: number): AddressCheck {
  if (platform.clientIpUnproven) return notRun("client_ip_unproven:weak");
  if (!bot.feedId || !platform.clientIp) return notRun("ua_claimed_unverified:weak");
  // The address of our own proxy or load balancer says nothing about the crawler behind it.
  if (!isPublicIp(platform.clientIp)) return notRun("client_ip_not_public:weak");
  const feed = FEEDS.get(bot.feedId);
  const snapshotAgeSec = matcher.ageSec(bot.feedId, nowMs);
  const checked = (status: Identity["status"], result: Identity["edgeCheck"]["result"], evidence: EvidenceCode): AddressCheck => ({
    status,
    check: { method: "ip_snapshot", result, ...(snapshotAgeSec !== undefined ? { snapshotAgeSec } : {}) },
    evidence,
  });
  switch (matcher.match(platform.clientIp, bot.feedId)) {
    case "matched":
      return checked("verified", "match", "ip_range_verified:hard");
    case "no_v6_coverage":
      return checked("claimed", "no_coverage", "ip_range_no_v6_coverage:weak");
    case "not_matched":
      if (feed?.completeness !== "stated") return checked("claimed", "no_coverage", "ip_range_unlisted_non_exhaustive:weak");
      // Vendors add ranges. An old copy may confirm a bot, but it may not accuse one.
      if (snapshotAgeSec !== undefined && snapshotAgeSec > (feed.mismatchMaxAgeHours ?? 0) * 3600) {
        return checked("claimed", "no_coverage", "snapshot_stale:weak");
      }
      return checked("mismatch", "miss", "ip_range_mismatch:hard");
    default:
      return notRun("ua_claimed_no_snapshot:weak");
  }
}

export function resolveIdentity(input: {
  signature: WebBotAuthCheckResult;
  platform: TrustedPlatformContext;
  declaredBot: BotRegistryEntry | null;
  matcher: IpSnapshotMatcher;
  nowMs: number;
}): IdentityResolution {
  const { signature, platform, declaredBot, matcher, nowMs } = input;
  const conflicts: IdentityConflict[] = [];
  const sig = signature.evidence ?? null;
  const signer = signature.signer ?? (sig?.signer ? findSigner(sig.signer) : null);
  const address = declaredBot ? checkAddress(declaredBot, platform, matcher, nowMs) : null;

  const trustedBot = canVerifyIdentity(platform.edge) ? platform.edge?.bot : undefined;
  const platformName = platform.edge ? platform.edge.platform : "";
  const platformEntry = trustedBot?.name ? findByPlatformName(trustedBot.name) : null;

  const out: IdentityResolution = {
    identity: null,
    conflicts,
    signature: sig,
    platform: { summary: "No platform bot verdict", evidence: [] },
    signed: { summary: "No Web Bot Auth signature", evidence: [] },
    declared: { summary: "User-Agent names no known bot", evidence: [] },
  };
  if (sig) {
    const code = sig.outcome === "verified" ? ("sig_verified:hard" as const) : (`sig_${sig.reason ?? sig.outcome}:weak` as const);
    out.signed = { summary: `Web Bot Auth: ${sig.outcome}${sig.reason ? ` (${sig.reason})` : ""}`, evidence: [code] };
  }
  if (trustedBot) {
    out.platform = {
      summary: `${platformName}: ${trustedBot.status}${trustedBot.name ? ` ${trustedBot.name}` : ""}${trustedBot.category ? ` [${trustedBot.category}]` : ""}`,
      evidence:
        trustedBot.status === "verified"
          ? [`${platformName}_verified_bot:hard`]
          : trustedBot.status === "impersonation"
            ? [`${platformName}_bot_impersonation:hard`]
            : [],
    };
  }
  if (declaredBot && address) {
    out.declared = { summary: `User-Agent claims ${declaredBot.name}: ${address.status}`, evidence: [address.evidence] };
  }
  const build = (
    status: Identity["status"],
    check: Identity["edgeCheck"],
    who: { name: string; operator?: string; class: AgentClass },
    bot: KnownBot | null,
  ): Identity => ({
    name: who.name.slice(0, 256),
    ...(who.operator ? { operator: who.operator } : {}),
    class: who.class,
    status,
    verifiable: isVerifiable(bot),
    edgeCheck: check,
  });
  const describe = (bot: BotRegistryEntry) => ({ name: bot.name, operator: bot.operator, class: bot.actor });
  const uaClaimedElsewhere = (operator?: string) => {
    if (!declaredBot) return false;
    out.uaClaim = declaredBot.name;
    return operator !== undefined && declaredBot.operator !== operator;
  };

  // 1. A verified signature wins.
  if (sig?.outcome === "verified" && signer) {
    out.identity = build(
      "verified",
      { method: "signature", result: "match" },
      { name: signer.name, operator: signer.operator, class: signer.actor },
      findBotByName(signer.name),
    );
    if (uaClaimedElsewhere(signer.operator)) conflicts.push("ua_vs_signature");
    if (trustedBot?.status === "impersonation") conflicts.push("platform_impersonation_vs_signature");
    if (trustedBot?.status === "verified" && platformEntry && platformEntry.operator !== signer.operator) {
      conflicts.push("platform_vs_signature");
    }
    return out;
  }

  // 2. The platform verified a bot.
  if (trustedBot?.status === "verified") {
    if (sig?.outcome === "invalid") conflicts.push("invalid_signature_vs_platform");
    if (!trustedBot.name && declaredBot && address?.status === "verified") {
      // The platform names nobody, and our own address check proves the User-Agent's claim.
      out.identity = build("verified", address.check, describe(declaredBot), declaredBot);
      return out;
    }
    const categoryActor = trustedBot.category ? mapVerifiedCategory(trustedBot.category) : undefined;
    const signed = trustedBot.via === "signature";
    out.identity = build(
      "verified",
      { method: signed ? "signature" : "platform", result: "match" },
      {
        name: platformEntry?.name ?? trustedBot.name ?? (signed ? `${platformName} signed agent` : `${platformName} verified bot`),
        operator: platformEntry?.operator,
        class: signed ? "ai_agent" : (platformEntry?.actor ?? categoryActor ?? "other_bot"),
      },
      platformEntry,
    );
    const otherOperator = uaClaimedElsewhere(platformEntry?.operator);
    const otherKind = !platformEntry && declaredBot && categoryActor && categoryActor !== declaredBot.actor;
    if (otherOperator || otherKind) conflicts.push("ua_vs_platform");
    return out;
  }

  // 3. The platform reports an impersonation.
  if (trustedBot?.status === "impersonation") {
    if (address?.status === "verified") conflicts.push("platform_impersonation_vs_ip");
    out.identity = build(
      "mismatch",
      { method: "platform", result: "miss" },
      {
        name: platformEntry?.name ?? trustedBot.name ?? declaredBot?.name ?? "unknown bot",
        operator: platformEntry?.operator ?? declaredBot?.operator,
        class: platformEntry?.actor ?? declaredBot?.actor ?? "other_bot",
      },
      platformEntry ?? declaredBot,
    );
    return out;
  }

  // 4. User-Agent plus address list.
  if (declaredBot && address) {
    out.identity = build(address.status, address.check, describe(declaredBot), declaredBot);
    return out;
  }

  // 5. Nobody sends `Signature-Agent` by accident: the sender says it is an agent. Unproven, not a person.
  if (sig?.signer) {
    const result =
      sig.outcome === "invalid" ? "invalid" : sig.reason === "directory-unavailable" || sig.reason === "key-not-found" ? "deferred" : "not_run";
    out.identity = build(
      "claimed",
      { method: "signature", result },
      signer ? { name: signer.name, operator: signer.operator, class: signer.actor } : { name: sig.signer, class: "other_bot" },
      signer ? findBotByName(signer.name) : null,
    );
  }
  return out;
}
