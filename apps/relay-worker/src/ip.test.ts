import { describe, expect, it } from "vitest";
import { ipKey } from "./ip.js";

describe("ipKey", () => {
  it("counts an IPv6 address by its /64, in any spelling", () => {
    expect(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:0DB8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8:1:2:ffff::")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipKey("::1")).toBe("0:0:0:0::/64");
    expect(ipKey("2001:db8:1:3::1")).not.toBe(ipKey("2001:db8:1:2::1"));
  });

  it("counts IPv4, mapped IPv4, and anything it cannot read as given", () => {
    expect(ipKey("203.0.113.7")).toBe("203.0.113.7");
    expect(ipKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipKey("unknown")).toBe("unknown");
    expect(ipKey("1::2::3")).toBe("1::2::3");
    expect(ipKey("1:2:3")).toBe("1:2:3");
    expect(ipKey("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9");
  });
});
