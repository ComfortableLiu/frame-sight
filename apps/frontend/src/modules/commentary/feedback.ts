import { App, message as staticMessage, Modal as staticModal, notification as staticNotification } from 'antd';

/** App.useApp() 返回的上下文实例：能消费 ConfigProvider 动态主题（静态函数做不到）。 */
export interface FeedbackApis {
  message: ReturnType<typeof App.useApp>['message'];
  modal: ReturnType<typeof App.useApp>['modal'];
  notification: ReturnType<typeof App.useApp>['notification'];
}

let holder: FeedbackApis | null = null;
let fallbackWarned = false;

/**
 * 桥接组件：渲染在 antd <App> 内部，把 useApp() 实例写入模块级 holder，
 * 供非组件代码（如 commentaryUtils.ts）经 getFeedback() 取用。自身不渲染任何内容。
 */
export function FeedbackBridge(): null {
  const apis = App.useApp();
  holder = apis;
  return null;
}

/**
 * 取反馈实例：优先返回 holder 中 App.useApp() 的上下文实例；
 * holder 未初始化（如组件树外被调用）时回退静态函数并告警一次，保证不炸。
 */
export function getFeedback(): FeedbackApis {
  if (holder) return holder;
  if (!fallbackWarned) {
    fallbackWarned = true;
    console.warn('[commentary] FeedbackBridge 尚未挂载，回退到 antd 静态 message/modal（无动态主题）');
  }
  return {
    message: staticMessage,
    modal: staticModal as unknown as FeedbackApis['modal'],
    notification: staticNotification,
  };
}
