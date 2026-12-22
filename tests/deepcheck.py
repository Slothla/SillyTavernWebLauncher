"""Same checks against the real server and the static build; prints one JSON line to compare."""
import os
from pathlib import Path
HERE = Path(__file__).resolve().parent

import json, sys, time
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
JS = r"""
async ([CARD, WI]) => {
  const token=(await (await fetch('/csrf-token')).json()).token;
  const H={'Content-Type':'application/json','X-CSRF-Token':token};
  const post=(p,b)=>fetch(p,{method:'POST',headers:H,body:JSON.stringify(b)});
  const out={};
  const fd0=new FormData(); fd0.append('avatar',new File([CARD],'Lina.json',{type:'application/json'})); fd0.append('file_type','json');
  const first=await (await fetch('/api/characters/import',{method:'POST',headers:{'X-CSRF-Token':token},body:fd0})).json();
  out.imported=/^Lina\d*$/.test(first.file_name||'');
  await post('/api/worldinfo/edit',WI);
  await post('/api/secrets/write',{key:'api_key_custom',value:'sk-test-not-real',label:'test',activate:true});
  const lina=await (await post('/api/characters/get',{avatar_url:first.file_name+'.png'})).json();
  out.merge=(await post('/api/characters/merge-attributes',{avatar:lina.avatar,data:{extensions:{world:'Lina Lore'}}})).status;
  let got=await (await post('/api/characters/get',{avatar_url:lina.avatar})).json();
  out.world=got.data.extensions.world;
  const wi=await (await post('/api/worldinfo/get',{name:'Lina Lore'})).json();
  out.wiEntries=Object.keys(wi.entries||{}).length;
  const fd=new FormData();
  const f={avatar_url:lina.avatar,ch_name:'Lina',description:'改过的描述',personality:got.personality,scenario:got.scenario,first_mes:got.first_mes,mes_example:got.mes_example,
    creator_notes:got.data.creator_notes,system_prompt:'',post_history_instructions:'',tags:'synthetic,edited',creator:'test',character_version:'2',talkativeness:'0.5',fav:'false',
    world:'Lina Lore',chat:got.chat,create_date:got.create_date,json_data:got.json_data,extensions:JSON.stringify(got.data.extensions),depth_prompt_prompt:'',depth_prompt_depth:'4',depth_prompt_role:'system'};
  for(const [k,v] of Object.entries(f))fd.append(k,v);
  fd.append('alternate_greetings','第二条开场白。');
  out.edit=(await fetch('/api/characters/edit',{method:'POST',headers:{'X-CSRF-Token':token},body:fd})).status;
  got=await (await post('/api/characters/get',{avatar_url:lina.avatar})).json();
  out.afterEdit={description:got.description,dataDescription:got.data.description,tags:got.tags,version:got.data.character_version,world:got.data.extensions.world,
    regex:(got.data.extensions.regex_scripts||[]).length,book:(got.data.character_book?.entries||[]).length,alt:got.data.alternate_greetings,first:got.first_mes.slice(0,8),spec:got.spec};
  const png=await (await post('/api/characters/export',{format:'png',avatar_url:lina.avatar})).blob();
  out.exportType=png.type; out.exportIsPng=new Uint8Array(await png.slice(0,4).arrayBuffer()).join(',');
  const fd2=new FormData(); fd2.append('avatar',new File([png],'Lina-export.png',{type:'image/png'})); fd2.append('file_type','png');
  const imp=await (await fetch('/api/characters/import',{method:'POST',headers:{'X-CSRF-Token':token},body:fd2})).json();
  out.reimportName=/^Lina\d*$/.test(imp.file_name||'');
  const again=await (await post('/api/characters/get',{avatar_url:imp.file_name+'.png'})).json();
  out.roundtrip={description:again.description,regex:(again.data.extensions.regex_scripts||[]).length,book:(again.data.character_book?.entries||[]).length,world:again.data.extensions.world};
  out.deleted=(await post('/api/characters/delete',{avatar_url:imp.file_name+'.png',delete_chats:true})).status;
  const chats=await (await post('/api/characters/chats',{avatar_url:lina.avatar})).json();
  out.chats=Array.isArray(chats)?chats.map(c=>({items:c.chat_items,jsonl:/\.jsonl$/.test(c.file_name)})):chats;
  out.preset=(await post('/api/presets/save',{apiId:'openai',name:'StwebTest',preset:{temperature:0.5}})).status;
  const st=await (await post('/api/settings/get',{})).json();
  out.presetListed=st.openai_setting_names.includes('StwebTest'); out.worldListed=st.world_names.includes('Lina Lore');
  const sec=await (await post('/api/secrets/read',{})).json();
  out.secret=(sec.api_key_custom||[]).map(s=>s.value.replace(/[^*]/g,'x')).at(-1);
  return out;
}"""
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = b.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    page.goto(BASE + '/', wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$", timeout=90000); time.sleep(4)
    for _ in range(2):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count(): ok.last.click(); time.sleep(2)
    out = page.evaluate(JS, [open(str(HERE / 'testcard.json')).read(), json.load(open(str(HERE / 'wi_edit.json')))])
    page.reload(wait_until='load'); time.sleep(6)
    for _ in range(3):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count(): ok.last.click(); time.sleep(1)
    page.evaluate("() => $('.character_select').filter((i,e)=>$(e).find('.ch_name').text().includes('Lina')).last().trigger('click')"); time.sleep(3)
    for _ in range(4):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count(): ok.last.click(); time.sleep(1)
    time.sleep(1)
    page.evaluate("""() => { $('#main_api').val('openai').trigger('change'); $('#chat_completion_source').val('custom').trigger('change'); $('#custom_api_url_text').val('http://127.0.0.1:8020/v1').trigger('input'); $('#custom_model_id').val('mock-model').trigger('input'); $('#api_button_openai').trigger('click'); }"""); time.sleep(4)
    n = page.locator('#chat .mes').count()
    page.fill('#send_textarea', '灯塔的规矩是什么？'); page.evaluate("() => $('#send_but').trigger('click')")
    try:
        page.wait_for_function("(n) => document.querySelectorAll('#chat .mes').length >= n + 2 && getComputedStyle(document.getElementById('mes_stop')).display === 'none'", arg=n, timeout=40000); time.sleep(1)
        out['loreReply'] = 'LORE_SEEN' in page.locator('#chat .mes .mes_text').last.inner_text()
    except Exception as e:
        out['loreReply'] = 'FAILED ' + str(e)[:100]
    out['mes'] = page.locator('#chat .mes').count()
    b.close()
print(json.dumps(out, ensure_ascii=False, sort_keys=True))
