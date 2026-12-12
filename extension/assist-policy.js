// 单次人工等待最多 40 秒，为宿主返回结果与说明留出时间。调用方可指定更短期限。
export const assistBudgetMs = 40000;

export function pausedAssistance({id,kind,tabId,site}, trigger='timeout') {
  const [reason,task]=({
    login:['login_required','登录'],register:['registration_required','注册'],
    password:['password_required','在原网页输入密码']
  })[kind] || ['user_action_required','处理当前步骤'];
  return {
    state:'paused', status:'paused', id, reason, trigger, tabId, site,
    resumeRequired:true, tabPreserved:true,
    message:(site || '当前网站')+'需要你'+task+'。等待已超时，任务已暂停。',
    next:'请向用户说明已完成的步骤和暂停原因，保留原标签并结束本轮。用户回复“继续”后，先核对原标签的地址和最新快照，不要重复之前的操作。'
  };
}
