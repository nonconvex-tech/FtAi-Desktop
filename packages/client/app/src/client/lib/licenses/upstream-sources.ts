/**
 * 地址栏补全所移植的上游来源清单（唯一真源）。
 *
 * 为什么要有这份数据：除各移植源码文件顶部保留标准 MPL-2.0 文件头外，应用内
 * 「设置 → 常规 → 开源许可」也经本文件展示来源与许可；本文件同时面向仓库维护者与用户，
 * 回答「哪段逻辑来自哪个上游提交」。
 *
 * 提交号写死到具体 revision 而不是分支名：地址栏行为随上游演进，只有钉住提交才能
 * 在升级时做逐行比对，也才能让用户看到许可对应的确切版本。
 */
export type UpstreamSource = {
  id: string;
  /** 上游仓库全名，与 GitHub 上的 owner/repo 一致，属于专有名称不翻译。 */
  name: string;
  /** 取用的提交号，展示在设置页并用于拼出可复查的链接。 */
  commit: string;
  /** 该提交的可浏览地址，「查看」按钮打开它。 */
  url: string;
  /** 从该仓库移植的文件路径，用于追溯具体来源。 */
  files: string[];
};

const APPLICATION_SERVICES_COMMIT = "237db6d2b7b766e7b8996c768db52ab6c1ab6a7f";
const GECKO_DEV_COMMIT = "5836a062726f715fda621338a17b51aff30d0a8c";

export const UPSTREAM_SOURCES: UpstreamSource[] = [
  {
    id: "application-services",
    name: "mozilla/application-services",
    commit: APPLICATION_SERVICES_COMMIT,
    url: `https://github.com/mozilla/application-services/tree/${APPLICATION_SERVICES_COMMIT}`,
    files: [
      "components/places/src/frecency.rs",
      "components/places/src/match_impl.rs",
    ],
  },
  {
    id: "gecko-dev",
    name: "mozilla/gecko-dev",
    commit: GECKO_DEV_COMMIT,
    url: `https://github.com/mozilla/gecko-dev/tree/${GECKO_DEV_COMMIT}`,
    files: [
      "browser/components/urlbar/UrlbarProviderPlaces.sys.mjs",
      "browser/components/urlbar/UrlbarProviderAutofill.sys.mjs",
      "browser/components/urlbar/UrlbarEventBufferer.sys.mjs",
      "browser/components/urlbar/SearchSuggestionController.sys.mjs",
      "browser/components/urlbar/UrlbarTokenizer.sys.mjs",
      "browser/components/urlbar/UrlbarUtils.sys.mjs",
    ],
  },
];
