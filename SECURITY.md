# Security

**Report a vulnerability privately** through GitHub: *Security → Report a vulnerability* in this repository. Please do not open a public issue.

Only the latest release gets fixes.

## What counts

- A request that ends the host process, blocks it, or changes the application's response.
- A forged identity that is reported as `verified`, or a genuine crawler that is reported as `mismatch`.
- A visit token that can be forged, or that reveals how a visitor was judged.
- Data in an event that the [event schema](schema/telemetry-v3.schema.json) does not list, or an address, token or email that should have been removed.
- Code or files from the network that run on install or import. This package has no dependencies and no install scripts.

## What is removed from paths

These parts are replaced, also when they are percent-encoded up to three times:

| Found | Becomes |
|---|---|
| Email addresses | `:email` |
| UUIDs, also inside a longer name (`inv_<uuid>.pdf`) | `:id` |
| JSON Web Tokens | `:token` |
| 32 or more hexadecimal digits | `:token` |
| 20 or more decimal digits in a row. Shorter ones stay, because shops and social networks number their pages with them | `:token` |
| Keys in 3 or more groups of the same length, 4 to 8 characters each, with letters and digits (`8F3KD-29DKA-7QX2M`) | `:token` |
| Random letters and digits, from about 16 characters | `:token` |
| 20 or more letters that are no words | `:token` |

Whether text is random is a guess. Measured with random tokens of each kind, this part is removed: hexadecimal 100%, base64url of 128 bits 99.5% and of 256 bits 99.9%, 20 mixed letters and digits 99.8%, 16 of them 94%, 32 small letters 96%, 24 mixed letters 93%. In the other direction, 0.1% of names made of joined words are removed by mistake.

**Not found:** shorter codes, short numbers, names of people, and secrets that look like words. Use `redactPath` for paths of your own that carry them. Queries are never recorded, except for the value of `utm_source` when it is a plain name. The same rules apply to User-Agents, MCP tool names and `utm_source`.

## What leaves your server

Events go to the sinks that you choose. Apart from that the SDK opens connections of its own only for two kinds of public files, without following redirects, with a time limit and a size limit:

- **Keys of signing agents**, from the address that the registry or your `signers` name. `verifySignatures: false` turns this off.
- **Address lists of bot operators**, from the addresses in the registry, at most once a day per list and process. `refreshAddressLists: false` turns this off. A new copy is used only if it passes the same checks as one that goes into the package.

No request can choose these addresses, and nothing about a visitor is sent.

## Known limits, by design

- **A perfect copy of a browser** that also posts page events looks like a browser. Nothing short of a challenge stops that. An agent that works in somebody's own browser is no copy at all, so it looks the same.
- **`X-Forwarded-For`** is believed as far as `trustProxy` says. If the server can be reached around your proxy, the sender chooses its address. `npx @weelkit/agent-telemetry doctor <url>` checks this.
- **Behind a CDN**, `edge` believes the CDN's headers once the request has proven that it came through it. The proof says nothing about each header. Cloudflare always sets `cf-connecting-ip` itself. It sets `cf-ipcountry` only while "IP Geolocation" is on, and CloudFront sets `CloudFront-Viewer-*` only if your origin request policy adds them. Otherwise a copy sent by a client may get through.
- **`edge.botHeaders`** believes `cf-verified-bot`. Turn it on only while the managed transform "Add bot protection headers" is on. Cloudflare does not document what happens to a client's copy when it is off.
- **`VERCEL=1`** in the environment counts as proof that Vercel sets `x-real-ip`. Do not copy it into the settings of another server, or pass `platform: "self_hosted"` to the Next.js adapter.
- **A signature can be replayed** until it expires, at most 24 hours. It proves who made it for this host. It covers the method and the path only if `signature.coveredComponents` names them, so a copy may ask for another page. `createLabeler()` reports the second use of a nonce; without a nonce it cannot. `signature.sigHash` lets you compare them yourself.
- **A visitor's own network** can look like one visitor. Many people behind one address with the same browser share a pseudonym.
- **`net.visitorKey` is a pseudonym, not anonymous.** It changes every day at midnight UTC. Whoever has the site secret can compute it for any address and any past day, so keep the secret away from the place where events are stored. To make old keys useless for good, change the secret; `previousSiteSecrets` keeps page views of that moment bound.
- **A client address** is sent for a visitor who claims to be a bot that can be checked by address. A person who sets such a User-Agent is one of them.
