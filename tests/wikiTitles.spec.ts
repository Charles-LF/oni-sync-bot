import assert from "node:assert/strict";
import { WikiService } from "../src/services/WikiService";

/**
 * BWiki 会把 `File:xxx.png` 规范化成 `文件:xxx.png` 再返回。
 * 批量查询如果拿返回标题当 key，调用方用原始标题去取就永远取不到，
 * 整个图片对账会误判成「目标站缺图」→ 每天把全站图片重新入队。
 */
function serviceWithTarget(response: unknown) {
  const service = new WikiService({} as any, {} as any);
  (service as any).bwikibot = {
    async request() {
      return response;
    },
    async query() {
      return response;
    },
  };
  return service;
}

describe("WikiService：图片上传与旧版本清理", () => {
  function targetService(rawRequest: (options: any) => Promise<any>) {
    const calls: any[] = [];
    const deletes: Array<{ title: string; reason: string; options: any }> = [];
    const service = new WikiService({} as any, {} as any);
    (service as any).bwikibot = {
      async getCsrfToken() {
        return "token-1";
      },
      options: { apiUrl: "https://bwiki.test/api.php" },
      async query() {
        return {
          query: {
            pages: [
              {
                title: "文件:A.png",
                imageinfo: [
                  { timestamp: "2026-02-02", sha1: "new" },
                  { timestamp: "2026-02-01", archivename: "20260201!A.png" },
                ],
              },
            ],
          },
        };
      },
      async delete(title: string, reason: string, options: any) {
        deletes.push({ title, reason, options });
        return { title, reason, logid: 1 };
      },
      async rawRequest(options: any) {
        calls.push(options);
        return rawRequest(options);
      },
    };
    return { service, calls, deletes };
  }

  it("清理旧版本用 imageinfo.archivename + oldimage，且标题带 File: 前缀", async () => {
    const { service, deletes } = targetService(async () => ({
      data: { delete: { title: "文件:A.png" } },
    }));

    const result = await service.deleteOldImageVersions("A.png");

    assert.deepEqual(result, { deleted: 1, failed: 0 });
    assert.equal(deletes.length, 1, "只删归档版本，当前版本不动");
    assert.ok(deletes[0].title.startsWith("File:"));
    assert.equal(deletes[0].options.oldimage, "20260201!A.png");
  });

  it("已知道归档版本时不再重复查 imageinfo", async () => {
    const { service, deletes } = targetService(async () => ({}));
    const serviceAny = service as any;
    let queries = 0;
    const originalQuery = serviceAny.bwikibot.query;
    serviceAny.bwikibot.query = async (...args: any[]) => {
      queries++;
      return originalQuery.apply(serviceAny.bwikibot, args);
    };

    const result = await service.deleteOldImageVersions("File:A.png", [
      "20260201!A.png",
    ]);

    assert.deepEqual(result, { deleted: 1, failed: 0 });
    assert.equal(queries, 0);
    assert.equal(deletes[0].title, "File:A.png");
  });

  it("删除失败会返回 failed 计数，调用方能告警", async () => {
    const { service } = targetService(async () => ({}));
    (service as any).bwikibot.delete = async () => {
      throw new Error("permission denied");
    };

    const result = await service.deleteOldImageVersions("A.png", [
      "20260201!A.png",
    ]);

    assert.deepEqual(result, { deleted: 0, failed: 1 });
  });

  it("上传返回同内容告警时抛可识别的重复错误（供跳过逻辑使用）", async () => {
    const { service } = targetService(async () => ({
      data: {
        upload: { result: "Warning", warnings: { "fileexists-no-change": "dup" } },
      },
    }));

    await assert.rejects(
      () => service.uploadImage("A.png", Buffer.from("x")),
      /fileexists-no-change/,
    );
  });

  it("上传告警不是重复时给出可读原因，而不是「未知响应」", async () => {
    const { service } = targetService(async () => ({
      data: {
        upload: { result: "Warning", warnings: { exists: "A.png 已存在" } },
      },
    }));

    await assert.rejects(() => service.uploadImage("A.png", Buffer.from("x")), /exists/);
  });

  it("上传成功不抛错", async () => {
    const { service } = targetService(async () => ({
      data: { upload: { result: "Success" } },
    }));

    await service.uploadImage("A.png", Buffer.from("x"));
  });
});

describe("WikiService：目标站标题规范化回填", () => {
  it("图片 sha1 同时按原始标题与规范化标题可取", async () => {
    const service = serviceWithTarget({
      batchcomplete: true,
      query: {
        normalized: [{ fromencoded: false, from: "File:A.png", to: "文件:A.png" }],
        pages: [{ title: "文件:A.png", imageinfo: [{ sha1: "aa" }] }],
      },
    });

    const map = await service.getTargetImagesSha1(["File:A.png"]);

    assert.deepEqual(map.get("File:A.png"), {
      sha1: "aa",
      missing: false,
      archived: [],
    });
    assert.deepEqual(map.get("文件:A.png"), {
      sha1: "aa",
      missing: false,
      archived: [],
    });
  });

  it("缺图也要按原始标题标记 missing", async () => {
    const service = serviceWithTarget({
      query: {
        normalized: [{ fromencoded: false, from: "File:B.png", to: "文件:B.png" }],
        pages: [{ title: "文件:B.png", missing: true }],
      },
    });

    const map = await service.getTargetImagesSha1(["File:B.png"]);

    assert.equal(map.get("File:B.png")?.missing, true);
    assert.deepEqual(map.get("File:B.png")?.archived, []);
  });

  it("批量查询同时带回归档版本名，供对账时补清历史版本", async () => {
    const service = serviceWithTarget({
      query: {
        pages: [
          {
            title: "File:A.png",
            imageinfo: [
              { sha1: "new" },
              { sha1: "old", archivename: "20260201!A.png" },
            ],
          },
        ],
      },
    });

    const map = await service.getTargetImagesSha1(["File:A.png"]);

    assert.equal(map.get("File:A.png")?.sha1, "new");
    assert.deepEqual(map.get("File:A.png")?.archived, ["20260201!A.png"]);
  });

  it("页面元数据同样按原始标题回填（含编辑摘要标记）", async () => {
    const service = serviceWithTarget({
      query: {
        normalized: [{ fromencoded: false, from: "Module:Dev/Foo", to: "模块:Dev/Foo" }],
        pages: [
          {
            title: "模块:Dev/Foo",
            lastrevid: 7,
            length: 12,
            revisions: [{ revid: 7, comment: "由：bot 触发更改，此时同步（oni-sync rev 99）" }],
          },
        ],
      },
    });

    const map = await service.getTargetPagesMeta(["Module:Dev/Foo"]);

    assert.equal(map.get("Module:Dev/Foo")?.revid, "7");
    assert.ok(map.get("Module:Dev/Foo")?.comment.includes("oni-sync rev 99"));
  });
});
