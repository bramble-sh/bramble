import { describe, expect, it } from "vitest";
import { limitedAddress } from "./address.ts";

describe("the address a limit counts", () => {
	it("is an IPv6 address's /64, however it is written", () => {
		const net = "2001:db8:1234:5678::/64";
		for (const ip of [
			"2001:db8:1234:5678::1",
			"2001:0DB8:1234:5678:ffff:0:0:9",
			"2001:db8:1234:5678:1:2:3:4",
			"2001:db8:1234:5678::1%eth0",
		])
			expect([ip, limitedAddress(ip)]).toEqual([ip, net]);
		expect(limitedAddress("2001:db8:1234:5679::1")).not.toBe(net);
		expect(limitedAddress("::1")).toBe("0:0:0:0::/64");
	});

	it("is an IPv4 address whole, also when it comes as IPv6", () => {
		for (const ip of ["203.0.113.9", "::ffff:203.0.113.9", "::FFFF:cb00:7109"])
			expect([ip, limitedAddress(ip)]).toEqual([ip, "203.0.113.9"]);
		expect(limitedAddress("203.0.113.10")).toBe("203.0.113.10");
	});

	it("is anything else as it came", () => {
		expect(limitedAddress("unknown")).toBe("unknown");
		expect(limitedAddress("")).toBe("");
	});
});
