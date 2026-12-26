import assert from "node:assert/strict";
import {
  buildSystemctlArgs,
  hasOpsAuthority,
  normalizeUnitName,
  OPS_MIN_AUTHORITY,
  OPS_SYSTEMCTL,
  parseSystemctlShow,
  ServiceControl,
} from "../src/plugins/console/ops";

function showOutput(props: Record<string, string>): string {
  return Object.entries(props)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

describe("服务运维面板", () => {
  it("权限校验必须已登录、未过期且达到 4 级", () => {
    const future = Date.now() + 60_000;
    assert.equal(OPS_MIN_AUTHORITY, 4);
    assert.equal(hasOpsAuthority(undefined), false);
    assert.equal(hasOpsAuthority({}), false);
    assert.equal(hasOpsAuthority({ auth: null }), false);
    assert.equal(
      hasOpsAuthority({ auth: { authority: 3, expiredAt: future } }),
      false,
    );
    assert.equal(
      hasOpsAuthority({ auth: { authority: 4, expiredAt: future } }),
      true,
    );
    assert.equal(
      hasOpsAuthority({ auth: { authority: 5, expiredAt: future } }),
      true,
    );
    assert.equal(
      hasOpsAuthority({ auth: { authority: 4, expiredAt: Date.now() - 1 } }),
      false,
    );
  });

  it("服务名只接受安全字符并自动补 .service", () => {
    assert.equal(normalizeUnitName("koishi"), "koishi.service");
    assert.equal(normalizeUnitName("caddy.service"), "caddy.service");
    assert.equal(normalizeUnitName(" my-app@1 "), "my-app@1.service");
    assert.throws(() => normalizeUnitName(""));
    assert.throws(() => normalizeUnitName("caddy; rm -rf /"));
    assert.throws(() => normalizeUnitName("caddy $(whoami)"));
  });

  it("解析 systemctl show 的 Key=Value 输出", () => {
    const props = parseSystemctlShow(
      [
        "LoadState=loaded",
        "ActiveState=active",
        "SubState=running",
        "MainPID=1234",
        "ActiveEnterTimestamp=Fri 2026-12-26 10:00:00 UTC",
        "",
      ].join("\n"),
    );
    assert.deepEqual(props, {
      LoadState: "loaded",
      ActiveState: "active",
      SubState: "running",
      MainPID: "1234",
      ActiveEnterTimestamp: "Fri 2026-12-26 10:00:00 UTC",
    });
  });

  it("启用 sudo 时通过 sudo -n 调用固定路径的 systemctl", () => {
    assert.deepEqual(
      buildSystemctlArgs(true, ["--no-block", "start", "caddy.service"]),
      {
        file: "sudo",
        args: [
          "-n",
          OPS_SYSTEMCTL,
          "--no-block",
          "start",
          "caddy.service",
        ],
      },
    );
    assert.deepEqual(buildSystemctlArgs(false, ["show", "caddy.service"]), {
      file: OPS_SYSTEMCTL,
      args: ["show", "caddy.service"],
    });
  });

  it("status 汇总两个服务的 systemd 状态与主机信息", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const control = new ServiceControl(
      {
        opsKoishiService: "koishi",
        opsCaddyService: "caddy",
        opsUseSudo: true,
      } as any,
      {
        exec: async (file, args) => {
          calls.push({ file, args });
          const unit = args[args.length - 1];
          if (unit === "koishi.service") {
            return {
              stdout: showOutput({
                LoadState: "loaded",
                ActiveState: "active",
                SubState: "running",
                UnitFileState: "enabled",
                MainPID: "111",
                ActiveEnterTimestamp: "Fri 2026-12-26 10:00:00 UTC",
                MemoryCurrent: "104857600",
                NRestarts: "2",
              }),
              stderr: "",
            };
          }
          return {
            stdout: showOutput({
              LoadState: "loaded",
              ActiveState: "inactive",
              SubState: "dead",
              UnitFileState: "enabled",
              MainPID: "0",
              ActiveEnterTimestamp: "",
              MemoryCurrent: "[not set]",
              NRestarts: "0",
            }),
            stderr: "",
          };
        },
      },
    );

    const result = await control.status();
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    // 状态轮询不能走 sudo，否则 auth.log 会被 PAM session 记录刷屏
    for (const call of calls) {
      assert.equal(call.file, OPS_SYSTEMCTL);
      assert.equal(call.args.length, 2);
      assert.equal(call.args[0], "show");
      assert.equal(call.args.includes("-n"), false);
    }
    assert.equal(result.services.length, 2);
    const koishi = result.services.find((item) => item.key === "koishi")!;
    const caddy = result.services.find((item) => item.key === "caddy")!;
    assert.equal(koishi.activeState, "active");
    assert.equal(koishi.mainPid, 111);
    assert.equal(koishi.memoryBytes, 104857600);
    assert.equal(koishi.restarts, 2);
    assert.equal(caddy.activeState, "inactive");
    assert.equal(caddy.mainPid, 0);
    assert.equal(caddy.memoryBytes, null);
    assert.equal(caddy.activeSince, null);
    assert.ok(result.system.hostname);
    assert.ok(result.system.totalMemory > 0);
  });

  it("单个服务状态失败时保留另一个服务的结果", async () => {
    const control = new ServiceControl({} as any, {
      exec: async (_file, args) => {
        if (args[args.length - 1] === "caddy.service") {
          throw new Error("sudo: a password is required");
        }
        return {
          stdout: showOutput({ ActiveState: "active", SubState: "running" }),
          stderr: "",
        };
      },
    });
    const result = await control.status();
    assert.equal(result.ok, false);
    assert.match(result.error || "", /sudo: a password is required/);
    const caddy = result.services.find((item) => item.key === "caddy")!;
    assert.match(caddy.error || "", /sudo/);
  });

  it("Caddy 动作立即执行并返回结果", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const control = new ServiceControl({} as any, {
      exec: async (file, args) => {
        calls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    });

    const result = await control.action({ service: "caddy", action: "reload" });
    assert.equal(result.ok, true);
    assert.equal(result.queued, true);
    assert.deepEqual(calls.length, 1);
    assert.deepEqual(calls[0].args, [
      "-n",
      OPS_SYSTEMCTL,
      "--no-block",
      "reload-or-restart",
      "caddy.service",
    ]);
  });

  it("Koishi 重启先返回再延迟提交，避免响应被自身重启掐断", async () => {
    const calls: string[][] = [];
    const control = new ServiceControl({} as any, {
      exec: async (_file, args) => {
        calls.push(args);
        return { stdout: "", stderr: "" };
      },
      selfActionDelayMs: 10,
    });

    const result = await control.action({
      service: "koishi",
      action: "restart",
    });
    assert.equal(result.ok, true);
    assert.equal(result.queued, true);
    assert.equal(calls.length, 0, "应立即返回，而不是等 systemctl 执行完");

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(-3), [
      "--no-block",
      "restart",
      "koishi.service",
    ]);
  });

  it("动作失败时返回 ok=false 与错误信息", async () => {
    const control = new ServiceControl({} as any, {
      exec: async () => {
        throw new Error("Failed to connect to bus");
      },
    });
    const result = await control.action({ service: "caddy", action: "stop" });
    assert.equal(result.ok, false);
    assert.equal(result.queued, false);
    assert.match(result.message, /Failed to connect to bus/);
  });

  it("拒绝未知服务或未知动作", async () => {
    const control = new ServiceControl({} as any, {
      exec: async () => ({ stdout: "", stderr: "" }),
    });
    await assert.rejects(
      () => control.action({ service: "nginx", action: "start" } as any),
      /未知的服务/,
    );
    await assert.rejects(
      () => control.action({ service: "caddy", action: "bogus" } as any),
      /未知的操作/,
    );
  });
});
