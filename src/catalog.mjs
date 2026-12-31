import {jobfillRoot} from './jobfill.mjs';
const s={type:'string'}, b={type:'boolean'}, i={type:'integer'}, obj={type:'object'}, array={type:'array',items:obj};
const tabId={type:'integer',minimum:1};
const locator={ref:s,selector:s,find:obj,snapshotId:s};
function tool(name,description,properties,required=[]) {
  return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}};
}
const page=(name,desc,props={},required=[])=>tool(name,desc,{tabId,...props},required);
export const definitions=[
  page('tabs','列出可用页面，后台打开、选择或关闭目标页。交给其他会话前用 releaseTab 释放自己持有的单页，必填 tabId 和 expectedUrl，保留页面和授权。后台运行默认开启，focusSuppressed=true 表示未切换前台。需要前台时请提示用户点击 PBS 中的网页标题，勿重试抢占焦点。',{action:{enum:['list','new','select','close','releaseTab']},expectedUrl:s,focus:b,label:s,requireUnowned:b,url:s},['action']),
  page('snapshot','观察当前文档并取得控件引用。status=paused 时说明进度、原因和继续方式并结束本轮。用户说继续后先核对原 tabId 的新快照，勿重放。login.state=account_visible 时核对目标页面，避免重复登录。遵循用户指定方式，否则可按 login.action=switch_method 的 ref 切换一次登录面板并重新观察。账号确认、扫码和授权留给用户。'),
  page('fill','填写字段并读回页面的实际值。',{snapshotId:s,fields:{type:'array',minItems:1,maxItems:32,items:obj},submit:b,submitRef:s},['fields']),
  page('type','在目标控件输入文本。',{...locator,text:s,clear:b,real:b,submit:b,expect:obj},['text']),
  page('click','优先用新快照 ref 或唯一 selector，少用坐标。主页面板可指定 expect:{visible:"CSS选择器"} 或 {hidden:"CSS选择器"}，已满足则不点击。dispatched 仅表示已派发，保存需另读回。未见效果先核对实际控件类型、遮挡与结果，勿重复保存或直接要求切前台。',{...locator,real:b,x:{type:'number'},y:{type:'number'},dragTo:obj,expect:obj}),
  page('select','按值选择原生选项。',{...locator,value:{anyOf:[s,{type:'array',items:s}]},values:{type:'array',items:s},expect:obj}),
  page('read_text','读取页面文本。',{format:s}),
  page('query','按选择器查找元素并读取其属性。',{selector:s,contains:s,limit:i,extract:obj,html:{anyOf:[b,i]}}),
  page('key','向控件发送按键。',{...locator,key:{anyOf:[s,{type:'array',items:s}]},repeat:i,real:b},['key']),
  page('scroll','滚动网页或滚动至控件。',{...locator,to:s,times:i,wait:i}),
  page('wait','等待文字、选择器或页面空闲。',{for:s,value:s,timeout:i},['for']),
  page('eval','在明确授权脚本的站点执行页面表达式。',{expr:s},['expr']),
  page('navigate','打开网页或进行后退、前进、刷新。',{action:s,url:s}),
  page('fetch','在页面来源下执行 HTTP 请求。',{url:s,init:obj,binary:b,via:s,maxBody:i,pages:obj,savePath:s},['url']),
  page('network','查看授权文档已观察到的网络资源。',{match:s,reload:b,index:i,body:s,maxBody:i}),
  page('download','下载已授权站点的文件。',{url:s,savePath:s,timeout:i},['url']),
  page('status','显示当前会话的操作说明。',{text:s},['text']),
  page('screenshot','截取授权页视口。默认缩放 JPEG，full 取原尺寸 PNG，fullPage 可截取整页。',{focus:b,full:b,fullPage:b,ref:s,snapshotId:s,savePath:s}),
  page('upload','向用户选定的文件控件附加本机文件。',{path:s,selector:s,dropSelector:s},['path']),
  page('ask','需要用户协助时等待最多 40 秒，timeout 单位毫秒。paused 时向用户说明进度、原因和继续方式并停止本轮。replied 为新建议；用户处理后先核对原页面，不能视为授权或登录成功。勿索要密码、验证码或证件号。',{prompt:s,title:s,suggestion:s,focus:b,targets:{type:'array',items:s},timeout:i,until:obj},['prompt']),
  page('act','按顺序执行受控操作，返回各步结果和核验。',{steps:array,verify:array,snapshotId:s,allowSensitive:b},['steps']),
  tool('learnings','读取或追加所选站点的工作笔记。',{domain:s,save:s}),
  tool('reload','重新加载本机已配对的扩展。',{}),
];
const draft=tool('jobfill_draft','执行用户指定的本地 Jobfill 请求并返回逐字段报告。仅经用户明确授权，可为本次网申单独使用 fillConfirmedResidentId，勿在请求中传入号码。',{requestFile:s},['requestFile']);
export const listTools=()=>jobfillRoot() ? [...definitions,draft] : definitions;

export function validateCall(name,args) {
  const spec=listTools().find(t=>t.name===name);
  if(!spec) throw new Error('未知或未安装的工具');
  if(!args || typeof args!=='object' || Array.isArray(args))throw new Error('参数必须为对象');
  if(name==='tabs' && args.action==='releaseTab' && (!args.tabId || !args.expectedUrl))
    throw new Error('释放单页必须提供 tabId 和 expectedUrl');
  const {properties,required}=spec.inputSchema;
  for(const key of Object.keys(args)){
    if(!Object.hasOwn(properties,key))throw new Error('未知参数 '+key);
    if(!matches(properties[key],args[key])) throw new Error('参数类型或范围无效 '+key);
  }
  for(const key of required)if(!Object.hasOwn(args,key))throw new Error('缺少参数 '+key);
}
function matches(spec,value) {
  if(spec.anyOf) return spec.anyOf.some(item=>matches(item,value));
  if(spec.enum) return spec.enum.includes(value);
  if(spec.type==='array') return Array.isArray(value) && value.length>=(spec.minItems??0) && value.length<=(spec.maxItems??Infinity) && value.every(v=>matches(spec.items,v));
  if(spec.type==='integer') return Number.isSafeInteger(value) && value>=(spec.minimum??-Infinity);
  if(spec.type==='object') return Boolean(value) && typeof value==='object' && !Array.isArray(value);
  return typeof value===spec.type;
}
