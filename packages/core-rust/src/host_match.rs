//! Which logins fit the site asking, for the apps' native code: the iOS, macOS and Android autofill
//! and the desktop's quick-access panel.
//!
//! The same rules as `@core`'s vault/uri-match.ts, for callers that are given a host and no full
//! address: ports are not looked at, and a rule that needs the whole address fits nothing. The
//! tests run that file's cases.

/// One login's websites, as the index keeps them.
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
pub struct LoginHosts {
    /// Hosts or whole addresses.
    pub hosts: Vec<String>,
    /// Each host's own rule, by position. A missing one is none.
    pub rules: Vec<Option<String>>,
    /// The older rule for the whole login, for hosts with none of their own.
    pub subdomain_match: Option<String>,
}

/// How a login fits a page.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
pub struct HostFit {
    /// For ordering, lower first: the page's own host, its parents nearest first, hosts under it,
    /// then the rest of the site.
    pub rank: u32,
    /// The saved host is neither above nor below the page's: `accounts.example.com` on `shop.example.com`. Fine to
    /// offer, but not the login a password typed on the page belongs to.
    pub sibling: bool,
}

const UNDER: u32 = 100;
const PER_PARENT: u32 = 1000;
const FAR: u32 = 1_000_000;

/// How each login fits, in the order given; `None` for one that doesn't.
///
/// `page` is the host asking, or an app's websites, any of which will do. `parents` are the domains
/// above it that Apple names too, most specific first: they widen no rule that is about the page's
/// own host.
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn fit_hosts(
    logins: Vec<LoginHosts>,
    page: Vec<String>,
    parents: Vec<String>,
) -> Vec<Option<HostFit>> {
    let page = normalized(&page);
    let parents = normalized(&parents);
    logins
        .iter()
        .map(|login| fit(login, &page, &parents))
        .collect()
}

fn normalized(hosts: &[String]) -> Vec<String> {
    hosts
        .iter()
        .map(|h| host_of(h.clone()))
        .filter(|h| !h.is_empty())
        .collect()
}

fn fit(login: &LoginHosts, page: &[String], parents: &[String]) -> Option<HostFit> {
    let saved: Vec<(String, Option<&str>)> = login
        .hosts
        .iter()
        .enumerate()
        .map(|(i, host)| {
            (
                host_of(host.clone()),
                login.rules.get(i).and_then(|r| r.as_deref()),
            )
        })
        .filter(|(host, _)| !host.is_empty())
        .collect();
    if saved
        .iter()
        .any(|(host, rule)| *rule == Some("never") && page.contains(host))
    {
        return None;
    }
    saved
        .iter()
        .filter_map(|(host, rule)| {
            let mode = match rule {
                Some("never" | "extensionOnly") => return None,
                Some(rule) => Some(*rule),
                None => login.subdomain_match.as_deref(),
            };
            match mode {
                Some("host" | "exact") => page.contains(host).then_some(HostFit {
                    rank: 0,
                    sibling: false,
                }),
                Some("subdomain") => nearest(host, page, parents, |p| is_under(p, host)),
                _ => {
                    let site = site_of(host);
                    let same = |p: &str| site_of(p) == site;
                    if !page.iter().chain(parents).any(|p| same(p)) {
                        return None;
                    }
                    nearest(host, page, parents, same).or(Some(HostFit {
                        rank: FAR,
                        sibling: true,
                    }))
                }
            }
        })
        .min_by_key(|f| f.rank)
}

/// The closest of the hosts `fits` allows. A parent only counts when the page's own host says
/// nothing, or the parent's login would tie with the page's.
fn nearest(
    saved: &str,
    page: &[String],
    parents: &[String],
    fits: impl Fn(&str) -> bool,
) -> Option<HostFit> {
    let own = page
        .iter()
        .filter(|p| fits(p))
        .filter_map(|p| closeness(saved, p))
        .min();
    if let Some(rank) = own {
        return Some(HostFit {
            rank,
            sibling: false,
        });
    }
    parents
        .iter()
        .zip(1..)
        .filter(|(p, _)| fits(p))
        .find_map(|(p, i)| {
            closeness(saved, p).map(|rank| HostFit {
                rank: i * PER_PARENT + rank,
                sibling: true,
            })
        })
}

/// `None` for two hosts neither of which is above the other.
fn closeness(saved: &str, page: &str) -> Option<u32> {
    if saved == page {
        Some(0)
    } else if is_under(page, saved) {
        Some(labels(page) - labels(saved))
    } else if is_under(saved, page) {
        Some(UNDER + labels(saved) - labels(page))
    } else {
        None
    }
}

/// Whether `host` is `parent` or below it.
fn is_under(host: &str, parent: &str) -> bool {
    host.strip_suffix(parent)
        .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}

fn labels(host: &str) -> u32 {
    host.split('.').count() as u32
}

/// The registrable domain, or the host itself for one with none: an IP address, `localhost`, or a
/// shared host's own name (`github.io`), whose tenants are separate sites.
fn site_of(host: &str) -> &str {
    if is_ip(host) {
        return host;
    }
    psl::domain_str(host).unwrap_or(host)
}

fn is_ip(host: &str) -> bool {
    host.contains(':') || host.parse::<std::net::Ipv4Addr>().is_ok()
}

/// The host of an address or a bare host, lower case, without a leading `www.`; empty for none.
///
/// `www.gov.uk` keeps its `www.`: what is left is no site, and every `*.gov.uk` is under it.
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn host_of(address: String) -> String {
    let lower = address.trim().to_lowercase();
    let rest = lower
        .split_once("://")
        .map_or(lower.as_str(), |(_, rest)| rest);
    // Browsers read a backslash as a slash, and what is before an @ as a name.
    let authority = rest.split(['/', '\\', '?', '#']).next().unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let host = if let Some(v6) = host_port.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else if host_port.matches(':').count() == 1 {
        host_port.split(':').next().unwrap_or("")
    } else {
        host_port
    };
    let host = host.strip_suffix('.').unwrap_or(host);
    match host.strip_prefix("www.") {
        Some(bare) if psl::domain_str(bare).is_some() => bare.to_string(),
        _ => host.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../core/src/vault/uri-match.vectors.json");

    fn login(hosts: &[(&str, Option<&str>)], legacy: Option<&str>) -> LoginHosts {
        LoginHosts {
            hosts: hosts.iter().map(|(h, _)| h.to_string()).collect(),
            rules: hosts.iter().map(|(_, r)| r.map(str::to_string)).collect(),
            subdomain_match: legacy.map(str::to_string),
        }
    }

    fn on(login: LoginHosts, page: &[&str], parents: &[&str]) -> Option<HostFit> {
        let list = |hosts: &[&str]| hosts.iter().map(|h| h.to_string()).collect();
        fit_hosts(vec![login], list(page), list(parents)).remove(0)
    }

    fn fits(saved: &str, page: &str) -> bool {
        on(login(&[(saved, None)], None), &[page], &[]).is_some()
    }

    #[test]
    fn agrees_with_the_shared_cases() {
        let cases: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        let mut compared = 0;
        for case in cases.as_array().unwrap() {
            let text = |key: &str| case[key].as_str();
            let (saved, page) = (text("saved").unwrap(), text("pageUrl").unwrap());
            let expected = case["expected"].as_bool().unwrap();
            // As the index has it: an app's address is no host, and a rule that needs the whole address is marked.
            let app = ["androidapp:", "android:", "iosapp:", "ios:", "appid:"]
                .iter()
                .any(|s| saved.starts_with(s));
            let host = if app { "" } else { saved };
            let rule = text("match").map(|m| {
                if matches!(m, "exact" | "startsWith" | "regex") {
                    "extensionOnly"
                } else {
                    m
                }
            });
            let got = on(login(&[(host, rule)], text("legacy")), &[page], &[]).is_some();
            let has_port = |url: &str| {
                url.split("://")
                    .last()
                    .unwrap()
                    .split('/')
                    .next()
                    .unwrap()
                    .contains(':')
            };
            // Only the extension knows the port, so there a port can rule out what fits here.
            if rule == Some("extensionOnly") {
                assert!(!got, "{case}");
            } else if expected || !(has_port(saved) || has_port(page)) {
                assert_eq!(got, expected, "{case}");
                compared += 1;
            }
        }
        assert!(compared > 30, "only {compared} cases compared");
    }

    #[test]
    fn a_site_is_its_registrable_domain() {
        assert!(fits("accounts.example.com", "shop.example.com"));
        assert!(fits("example.co.uk", "shop.example.co.uk"));
        assert!(!fits("one.co.uk", "two.co.uk"));
        assert!(!fits("alice.github.io", "bob.github.io"));
        assert!(!fits("github.io", "alice.github.io"));
        assert!(!fits("alice.github.io", "github.io"));
        assert!(!fits("example.com", "example.com.evil.net"));
        assert!(!fits("example.com", "notexample.com"));
    }

    #[test]
    fn hosts_without_a_domain_fit_only_themselves() {
        assert!(fits("192.168.1.10", "192.168.1.10"));
        assert!(!fits("192.168.1.10", "192.168.1.11"));
        assert!(!fits("10.0.1.10", "192.168.1.10"));
        assert!(fits("http://[::1]:8080/", "[::1]"));
        assert!(!fits("[fe80::1]", "[fe80::2]"));
        assert!(fits("localhost", "localhost"));
        assert!(!fits("nas", "router"));
        assert!(!fits("", ""));
        assert!(!fits("example.com", ""));
    }

    #[test]
    fn www_is_dropped_only_before_a_site() {
        assert_eq!(host_of("https://www.GitHub.com/login".into()), "github.com");
        assert_eq!(host_of("www.gov.uk".into()), "www.gov.uk");
        assert_eq!(host_of("www.com".into()), "www.com");
        assert!(!fits("www.gov.uk", "council.gov.uk"));
        assert!(!fits("www.com", "example.com"));
        assert!(on(
            login(&[("www.gov.uk", Some("subdomain"))], None),
            &["council.gov.uk"],
            &[]
        )
        .is_none());
    }

    #[test]
    fn an_address_is_read_as_a_browser_reads_it() {
        for (raw, host) in [
            ("https://bank.example@evil.example/", "evil.example"),
            ("https://evil.example\\@bank.example/", "evil.example"),
            ("https://evil.example#@bank.example", "evil.example"),
            ("https://evil.example?@bank.example", "evil.example"),
            ("nas.local:5000", "nas.local"),
            ("https://[2001:DB8::1]:443/x", "2001:db8::1"),
            (" Example.COM. ", "example.com"),
            ("https://", ""),
        ] {
            assert_eq!(host_of(raw.into()), host, "{raw}");
        }
    }

    #[test]
    fn rules_are_each_hosts_own_then_the_logins() {
        let sub = &["app.example.com"];
        assert!(on(
            login(&[("example.com", Some("host"))], None),
            sub,
            &["example.com"]
        )
        .is_none());
        assert!(on(
            login(&[("example.com", None)], Some("exact")),
            sub,
            &["example.com"]
        )
        .is_none());
        assert!(on(
            login(&[("example.com", Some("subdomain"))], Some("exact")),
            sub,
            &[]
        )
        .is_some());
        assert!(on(
            login(&[("app.example.com", Some("subdomain"))], None),
            &["example.com"],
            &[]
        )
        .is_none());
        assert!(on(
            login(&[("example.com", Some("baseDomain"))], Some("exact")),
            sub,
            &[]
        )
        .is_some());
        // An app that names two websites of its own.
        assert!(on(
            login(&[("example.org", Some("subdomain"))], None),
            &["example.com"],
            &["example.org"]
        )
        .is_some());
        assert!(on(
            login(&[("example.com", Some("extensionOnly"))], None),
            &["example.com"],
            &[]
        )
        .is_none());
    }

    #[test]
    fn never_keeps_the_login_off_that_host_alone() {
        let both = || {
            login(
                &[("example.com", None), ("admin.example.com", Some("never"))],
                None,
            )
        };
        assert!(on(both(), &["admin.example.com"], &["example.com"]).is_none());
        assert!(on(both(), &["shop.example.com"], &["example.com"]).is_some());
        // Apple naming the parent doesn't turn the page into it.
        let parent = login(
            &[
                ("app.example.com", Some("host")),
                ("example.com", Some("never")),
            ],
            None,
        );
        assert!(on(parent, &["app.example.com"], &["example.com"]).is_some());
    }

    #[test]
    fn the_closest_login_comes_first() {
        let order = |page: &[&str], parents: &[&str], saved: &[&str]| {
            let mut hosts = saved.to_vec();
            hosts.sort_by_key(|h| on(login(&[(h, None)], None), page, parents).unwrap().rank);
            hosts.iter().map(|h| h.to_string()).collect::<Vec<_>>()
        };
        let saved = [
            "d1.example.com",
            "a.stats.example.com",
            "example.com",
            "stats.example.com",
        ];
        let expected = [
            "stats.example.com",
            "example.com",
            "a.stats.example.com",
            "d1.example.com",
        ];
        assert_eq!(order(&["stats.example.com"], &[], &saved), expected);
        assert_eq!(
            order(&["stats.example.com"], &["example.com"], &saved),
            expected
        );
        let two = on(
            login(
                &[("d1.example.com", None), ("stats.example.com", None)],
                None,
            ),
            &["stats.example.com"],
            &[],
        );
        assert_eq!(
            two,
            Some(HostFit {
                rank: 0,
                sibling: false
            })
        );
    }

    #[test]
    fn a_sibling_is_told_apart() {
        let sibling = |saved: &str, parents: &[&str]| {
            on(
                login(&[(saved, None)], None),
                &["shop.example.com"],
                parents,
            )
            .unwrap()
            .sibling
        };
        assert!(sibling("accounts.example.com", &[]));
        assert!(sibling("accounts.example.com", &["example.com"]));
        assert!(!sibling("example.com", &["example.com"]));
        assert!(!sibling("a.shop.example.com", &[]));
    }
}
