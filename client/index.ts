import { Context } from "@koishijs/client";
import Calculator from "./Rocketcalculator/calculator.vue";
import CalculatorIndex from "./Rocketcalculator/index.vue";
import SyncIndex from "./onisync/index.vue";
import SyncDashboard from "./onisync/dashboard.vue";
import WikiDashboard from "./wiki/dashboard.vue";
import FeedbackDashboard from "./feedback/dashboard.vue";
import AdminDashboard from "./admin/dashboard.vue";

export default (ctx: Context) => {
  ctx.page({
    id: "home",
    name: "同步运维",
    path: "/",
    icon: "activity:home",
    order: 1000,
    component: SyncIndex,
    // @ts-ignore
    fields: ["onisync"],
  });
  // 独立侧边栏入口：Wiki 数据看板（与「同步运维」平级，可自由切换）
  ctx.page({
    id: "wiki-stats",
    name: "Wiki 数据",
    path: "/wiki-stats",
    icon: "clipboard-list",
    order: 990,
    component: WikiDashboard,
  });
  // 反馈工单：列表 + 回复弹窗
  ctx.page({
    id: "feedbacks",
    name: "反馈工单",
    path: "/feedbacks",
    icon: "paper-plane",
    order: 980,
    component: FeedbackDashboard,
  });
  // 服务控制：控制 Koishi / Caddy 的启动、停止、重启与重载
  // 后端 listener 强制要求登录且 authority >= 4
  ctx.page({
    id: "admin",
    name: "服务控制",
    path: "/admin",
    icon: "setting",
    order: 970,
    authority: 4,
    component: AdminDashboard,
  });
  ctx.page({
    name: "火箭计算器",
    path: "/calculator",
    component: CalculatorIndex,
  });
  ctx.slot({
    type: "calculator",
    component: Calculator,
  });
  ctx.slot({
    type: "onisync",
    component: SyncDashboard,
  });

  // 覆盖内置欢迎页后需要强制重新解析一次当前路由，否则仍渲染旧组件。
  //
  // 注：console 的首次导航发生在插件页面注册之前，直接刷新 `/feedbacks` /
  // `/wiki-stats` 会先退回首页（console 自身机制），点侧边栏图标即可正常进入。
  ctx.on("ready", () => {
    ctx.$router.cache["home"] = "/";
    if (ctx.$router.router.currentRoute.value.fullPath === "/") {
      void ctx.$router.router.replace("/").catch(() => undefined);
    }
  });
};
