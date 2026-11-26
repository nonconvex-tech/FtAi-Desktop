import { expect, it } from "vitest";
import { httpLink } from "@/lib/http-link";

/** 插件打开网页的入口只放行 http(s)：其他协议可能经系统拉起本机程序或打开本地文件。 */
it("放行 http(s) 地址，拒绝其他协议与无效地址", () => {
  expect(httpLink("https://maintainer.example/app").href).toBe("https://maintainer.example/app");
  expect(httpLink("http://127.0.0.1:8080/").href).toBe("http://127.0.0.1:8080/");
  expect(() => httpLink("file:///etc/passwd")).toThrow("only http(s) links can be opened");
  expect(() => httpLink("ftai://session/1")).toThrow("only http(s) links can be opened");
  expect(() => httpLink("not a url")).toThrow("invalid link");
});
