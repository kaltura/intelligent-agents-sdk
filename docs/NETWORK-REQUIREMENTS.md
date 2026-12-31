# Network requirements

What a company network must allow for an app built with this SDK. Send this page to the person who runs the firewall or web filter. App builders: [Find out why a connection failed](architecture-reference/resilience-and-failure-handling.md#find-out-why-a-connection-failed) shows what to display when the network blocks the avatar.

## What to ask the network team

| Ask | Why |
|---|---|
| Allow the hosts below on TCP 443, including WebSocket upgrades | The control connection and the media setup use them |
| Allow the relay host on UDP and TCP, ports 80 and 443 | Audio and video travel through it |
| Do not inspect or re-sign traffic to these hosts | Inspection breaks WebSocket, the media keys and the relay's TLS stream |
| Do not hold these hosts in a "newly observed", "newly registered" or "unrated" category | A web filter that blocks that category blocks the avatar |

## Hosts

These are the hosts of the US region. The conversation, API and Genie hosts are SDK defaults. The media hosts come from the `appInit` response, as `srsBaseUrl` and `turnServerUrl`. In another region, read all three from `appInit`. Region API hosts are in [Regions and base URLs](api/authentication.md#regions-and-base-urls).

| Host | Used for | Port and protocol | Called from |
|---|---|---|---|
| `conversation.avatar.us.kaltura.ai` | Live control connection | 443, HTTPS and WebSocket | Browser |
| `srs.avatar.us.kaltura.ai` | Media setup (WHEP) | 443, HTTPS | Browser |
| `turn.avatar.us.kaltura.ai` | Media relay | UDP 80 and 443, TCP 80, TLS on TCP 443 | Browser |
| `api.avatar.us.kaltura.ai` | `appInit`, agent management | 443, HTTPS | Your server, and the browser in widget apps |
| `genie.nvp1.ovp.kaltura.com` | Tool replies, conversations | 443, HTTPS | Browser |
| `www.kaltura.com` | Kaltura API. The network check uses it as its control host | 443, HTTPS | Your server |

Allow the hosts by exact name. A wildcard such as `*.kaltura.ai` also works, but some filters match only one subdomain level.

## Ports for media

The relay offers four routes. The browser picks one that works.

| Route | Port | Note |
|---|---|---|
| UDP | 80 | Media over UDP |
| UDP | 443 | Some firewalls treat UDP 443 as QUIC and block it |
| TCP | 80 | Media over TCP |
| TLS over TCP | 443 | Last fallback. It is not HTTP, so a proxy that decrypts HTTPS breaks it |

The last route needs only TCP 443. Turn off SIP ALG on the firewall: it can corrupt relay packets. Keep WebSocket idle timeouts above 5 minutes.

## Do not inspect these hosts

| Traffic | Why inspection fails |
|---|---|
| WebSocket | Some gateways need WebSocket enabled, and cut idle connections |
| Media | Keys are agreed end to end. A device in the middle makes the key exchange fail |
| TLS relay on 443 | It carries media, not web pages, so a web proxy cannot read it |
| Everything | A re-signed certificate fails in every browser and tool that does not trust the firewall's authority |

Without an exemption, the browser shows a certificate error (`ERR_CERT_AUTHORITY_INVALID`) and Node reports `tls_untrusted`. Do not ask users to click through the warning or to turn certificate checks off.

## When a web filter blocks a "new" domain

Web filters rate a host from the vendor's database. A host the vendor has not seen before lands in a category such as "Newly Observed Domain" until the vendor rates it. A policy that blocks that category blocks the host, however old the domain is. The admin fixes it in two places: allow the hosts in the web filter, and exempt them from TLS inspection. The table lists where each vendor keeps those settings.

| Product | Category that catches a new host | Allow the hosts | Exempt from TLS inspection |
|---|---|---|---|
| FortiGate | Newly Observed Domain, Newly Registered Domain | [Web Rating Override into a custom category set to Allow](https://community.fortinet.com/fortigate-3/technical-tip-whitelisting-url-categorized-as-newly-observed-domain-180991) | [Exempt list in the SSL/SSH inspection profile](https://docs.fortinet.com/document/fortigate/8.0.2/administration-guide/122078/deep-inspection) |
| Palo Alto Networks | newly-registered-domain, unknown | [Custom URL category set to Allow](https://docs.paloaltonetworks.com/advanced-url-filtering/administration/url-filtering-basics/url-categories) | [Decryption exclusion by host name](https://docs.paloaltonetworks.com/pan-os/11-1/pan-os-admin/decryption/decryption-exclusions/exclude-a-server-from-decryption) |
| Check Point | Uncategorized | Custom site object, then an allow rule | [Bypass rule in HTTPS Inspection](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_ThreatPrevention_AdminGuide/Content/Topics-SECMG/HTTPS-Inspection.htm) |
| Zscaler Internet Access | Newly Registered and Observed Domains | [Custom URL category and an Allow rule above the block](https://help.zscaler.com/zia/configuring-custom-url-categories) | [SSL/TLS Inspection rule with Do Not Inspect](https://help.zscaler.com/zia/configuring-ssltls-inspection-policy) |
| Cisco Umbrella and Secure Access | Newly Seen Domains | [Allow destination list](https://www.cisco.com/c/en/us/support/docs/security/umbrella/224735-enable-newly-seen-domains-security.html) | [Selective Decryption List or Do Not Decrypt List](https://www.cisco.com/c/en/us/support/docs/security/umbrella/225056-troubleshoot-non-browser-applications.html) |
| Cloudflare Gateway | New Domains, Newly Seen Domains | [HTTP or DNS policy with Allow](https://developers.cloudflare.com/cloudflare-one/traffic-policies/http-policies/) | [HTTP policy with Do Not Inspect](https://developers.cloudflare.com/cloudflare-one/traffic-policies/http-policies/) |
| Netskope | Newly Registered Domain, Newly Observed Domain, Uncategorized | Custom category or allow rule in a Real-time Protection policy | [SSL Decryption policy with Do Not Decrypt](https://docs.netskope.com/en/add-bypasses-in-netskope/) |
| Forcepoint | Newly Registered Websites | [Category exception or custom category](https://help.forcepoint.com/websec/en-us/cloud/admin_guide/wsc_csgph_en-us.pdf) | [SSL Decryption Bypass list](https://help.forcepoint.com/websec/en-us/cloud/admin_guide/wsc_csgph_en-us.pdf) |
| Symantec Cloud SWG | No age category. An unrated host shows as uncategorized | Content filtering exception by URL | [TLS/SSL Interception Policy with Do Not Intercept](https://techdocs.broadcom.com/us/en/symantec-security-software/web-and-network-security/cloud-swg/help/about_ssl_co/ssl-policy.html) |
| Trellix and Skyhigh | Uncategorized or Unverified reputation | Global Allowlist | [SSL Scanner rule placed below the allowlist](https://success.skyhighsecurity.com/Skyhigh_Secure_Web_Gateway_(On-Prem)/Secure_Web_Gateway_Product_Guide/Best_Practices/HTTPS_Inspection/SSL_Scanner_Rule_Examples) |
| Microsoft Defender for Endpoint | Newly registered domains, under Uncategorized | [Allow indicator for the domain](https://learn.microsoft.com/en-us/defender-endpoint/web-content-filtering) | Not needed. It does not decrypt TLS |
| Cisco Meraki MX | Newly Seen Domains | [Allow list URL patterns](https://documentation.meraki.com/SASE_and_SD-WAN/MX/Operate_and_Maintain/Content_Filtering_and_Threat_Protection/Content_Filtering) | Not needed. It reads the host name only |
| SonicWall | Not Rated | Re-rate the host, or allow it in the content filter | [Common Name exclusion in DPI-SSL](https://www.sonicwall.com/support/knowledge-base/how-to-configure-dpi-ssl-cfs-category-based-exclusions-inclusions/kA1VN0000000LUJ0A2) |
| WatchGuard | Newly Registered Websites | [WebBlocker exception](https://www.watchguard.com/help/docs/help-center/en-us/content/en-us/Fireware/services/webblocker/webblocker_troubleshoot_c.html) | [Domain Names rule with Allow in the HTTPS proxy](https://www.watchguard.com/help/docs/help-center/en-us/content/en-us/Fireware/proxies/https/https_domain_names_c.html) |
| Sophos Firewall | Newly registered websites | Web exception | [SSL/TLS inspection rule with Don't decrypt](https://docs.sophos.com/nsg/sophos-firewall/22.0/Help/en-us/webhelp/onlinehelp/AdministratorHelp/RulesAndPolicies/SSLTLSInspectionRules/SSLTLSExcludeWebsite/) |

A rated host can still be blocked by policy: some filters block their AI categories, for example Forcepoint's "Other AI ML Applications" and "Generative AI". Allow the hosts there too. An admin can also ask the vendor to rate a host, but the answer takes time and the local allow rule works at once.

## Check a network

```js
import { checkNetwork } from '@kaltura/intelligent-agents/experience';

const net = await checkNetwork({ urls: [conversationManagerUrl] });
console.log(net.cause);    // 'reachable', 'filtered', 'websocket_blocked', 'unreachable', 'offline' or 'unknown'
console.log(net.report);   // plain text for the network team, host names only
```

A failed `connect()` at the server handshake carries the same result as `error.network`. Causes and what to show: [Find out why a connection failed](architecture-reference/resilience-and-failure-handling.md#find-out-why-a-connection-failed). The HTTPS probes send no token, cookie, custom header or referrer. The WebSocket probe sends the browser's standard handshake, with `Origin` and any cookies the browser holds for that host.
