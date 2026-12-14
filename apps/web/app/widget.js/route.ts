export function GET() {
  const script = `(function(){
 const script=document.currentScript,bot=script?.dataset.bot,api=script?.dataset.api;
 if(!bot||!api)return;
 const root=document.createElement('div');
 root.style.cssText='position:fixed;bottom:12px;right:12px;z-index:2147483647';
 document.body.append(root);
 const view=root.attachShadow({mode:'open'});
 view.innerHTML='<style>*{box-sizing:border-box} :host{color-scheme:dark;font:15px/1.5 system-ui;color:#f5f8f3} section{width:min(350px,calc(100vw - 24px));max-height:calc(100dvh - 80px);border:1px solid #66665e;border-radius:10px;background:#0b110d;padding:16px;margin-bottom:8px;overflow:auto}section[hidden]{display:none}button,input{font:inherit;border-radius:6px;padding:9px 12px}button{border:0;background:#a5ff35;color:#151515;font-weight:650;cursor:pointer;min-height:44px}button:disabled{opacity:.65}input{width:100%;background:#222;color:#fff;border:1px solid #858579;margin:4px 0 8px}button:focus-visible,input:focus-visible{outline:3px solid #a5ff35;outline-offset:2px}#log{max-height:34dvh;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap}#toggle{display:block;margin-left:auto}</style><section id="chat" aria-label="Chat" hidden><div id="log" role="log" aria-live="polite"></div><form><label>Message<input required maxlength="4000"></label><button>Send</button></form><div role="status"></div></section><button id="toggle" aria-controls="chat" aria-expanded="false">Open chat</button>';
 const panel=view.querySelector('section'),toggle=view.querySelector('#toggle'),log=view.querySelector('#log'),form=view.querySelector('form'),input=form.querySelector('input'),send=form.querySelector('button'),status=view.querySelector('[role=status]');
 const endpoint=api.replace(/\\/$/,'')+'/v1/public/chatbots/'+encodeURIComponent(bot);
 function open(value){panel.hidden=!value;toggle.setAttribute('aria-expanded',String(value));toggle.textContent=value?'Close chat':'Open chat';(value?input:toggle).focus()}
 function line(text){const p=document.createElement('p');p.textContent=text;log.append(p);log.scrollTop=log.scrollHeight}
 toggle.onclick=()=>open(panel.hidden);
 view.addEventListener('keydown',event=>{if(event.key==='Escape'&&!panel.hidden)open(false)});
 const challenge=location.hash.match(/^#rag-check=([a-f0-9-]{36})$/i)?.[1];
 fetch(endpoint).then(async r=>{if(!r.ok)throw Error();const c=await r.json();if(c.welcomeMessage&&!log.childElementCount)line(c.welcomeMessage);
 if(challenge&&c.publicId===bot&&root.isConnected){
 void fetch(endpoint+'/startup',{method:'POST',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',headers:{'content-type':'application/json'},body:JSON.stringify({challenge})}).catch(()=>{});
 }
 }).catch(()=>{if(!log.childElementCount)status.textContent='Unable to load the greeting.'});
 form.onsubmit=async e=>{
 e.preventDefault();const question=input.value.trim();if(!question||send.disabled)return;
 send.disabled=true;input.readOnly=true;status.textContent='Waiting for an answer…';
 try {const r=await fetch(endpoint+'/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({question})});
 if(!r.ok)throw Error();const result=await r.json();
 const answer=result.answer||(result.status==='no_context'?'No relevant knowledge is available.':'');
 if(!answer)throw Error();line('You: '+question);line(answer);input.value='';status.textContent='';
 }catch{status.textContent='Could not send this message. Try again.'}
 finally{send.disabled=false;input.readOnly=false}
 };
 })()`;
  return new Response(script, {
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300'
    }
  });
}
