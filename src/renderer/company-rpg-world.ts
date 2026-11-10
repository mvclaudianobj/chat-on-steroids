/**
 * Event-driven Company pixel office. World layout and tile graphics are adapted
 * from Habblaud's project-room / elevator / garden vocabulary (MIT, 2026
 * Márcio Junior); Company/broker remains the sole authority on worker state.
 * License and asset credits: company-assets/LICENSE.md.
 */
import { paintCompanyCharacter, paintCompanyRoom } from './company-pixel-art.js';

export type CompanyRpgState =
  'working'|'approval-wait'|'shell-wait'|'needs-ceo'|'review'|'available-confirmed'|
  'meeting-present'|'disconnected'|'unverified';
export type CompanyRpgRoom = 'desks'|'meeting'|'rest'|'attention'|'offline';
export interface CompanyRpgObservation {
  seat: string;
  state: string;
  source: string;
  error: boolean;
  taskTitle?: string|null;
  /** Presentation only, never an attestation of meeting presence or availability. */
  visualRoom?: 'rest'|'meeting';
}
export interface CompanyRpgLayout {
  projects: Array<{ id:string; title:string }>;
  /** Only tickets from the existing Company snapshot, not broker claims. */
  assignments: Record<string,string>;
  areas: Array<{ role:string; name:string; displayName?:string }>;
  seatNames?: Record<string,string>;
  seatRoles: Record<string,string>;
  /** Presentation-only native workers already attributed to an explicitly confirmed seat. */
  helpersBySeat?: Record<string,Array<{id:string;name:string;level:'intern'|'junior'|'mid'|'helper';state:string;archived?:boolean}>>;
}
type SceneKind = 'project'|'department'|'rest'|'meeting'|'attention'|'offline'|'garden';
interface Room { element:HTMLElement; list:HTMLElement; heading:HTMLElement; kind:SceneKind; }
const statuses = new Set<CompanyRpgState>([
  'working','approval-wait','shell-wait','needs-ceo','review',
  'available-confirmed','meeting-present','disconnected','unverified'
]);
export function companyRpgRoom(state:CompanyRpgState):CompanyRpgRoom {
  if(state==='meeting-present'||state==='review')return 'meeting';
  if(state==='available-confirmed')return 'rest';
  if(state==='needs-ceo'||state==='approval-wait')return 'attention';
  if(state==='working'||state==='shell-wait')return 'desks';
  return 'offline';
}
function safeState(row:CompanyRpgObservation|undefined,demo:boolean):CompanyRpgState {
  if(!row||demo||row.error||!statuses.has(row.state as CompanyRpgState))return 'unverified';
  const state=row.state as CompanyRpgState;
  if(['working','approval-wait','shell-wait'].includes(state)&&!['broker','session'].includes(row.source))return 'unverified';
  if(state==='meeting-present'&&row.source!=='meeting')return 'unverified';
  if(state==='available-confirmed'&&!['company','session'].includes(row.source))return 'unverified';
  if(['needs-ceo','review'].includes(state)&&!['company','session'].includes(row.source))return 'unverified';
  return state;
}
type Motion=(element:HTMLElement,from:DOMRect,to:DOMRect)=>void;
function animateMovement(element:HTMLElement,from:DOMRect,to:DOMRect):void {
  const dx=from.left-to.left,dy=from.top-to.top;
  if(!Number.isFinite(dx+dy)||(!dx&&!dy)||typeof element.animate!=='function')return;
  element.animate([{transform:`translate(${dx}px, ${dy}px)`},{transform:'translate(0, 0)'}],
    {duration:420,easing:'cubic-bezier(.22,1,.36,1)'});
}
const hash=(name:string)=>{let n=2166136261;for(const c of name){n=Math.imul(n^c.charCodeAt(0),16777619);}return n>>>0;};
const defaults:CompanyRpgLayout={projects:[],assignments:{},areas:[],seatRoles:{}};
export function createCompanyRpgWorld(
  root:HTMLElement,
  translate:(key:string)=>string,
  reducedMotion:()=>boolean=()=>window.matchMedia?.('(prefers-reduced-motion: reduce)').matches??false,
  move:Motion=animateMovement,
  openInspector:(seat:string)=>void=()=>undefined,
  openManager:(role:string)=>void=()=>undefined
):{update(seats:string[],observations:CompanyRpgObservation[],demo:boolean,layout?:CompanyRpgLayout):void;setVisible(visible:boolean):void} {
  const header=document.createElement('div');header.className='company-pixel-header';
  const title=document.createElement('h2');title.className='company-pixel-title';
  const hint=document.createElement('p');hint.className='company-muted';
  const legend=document.createElement('p');legend.className='company-pixel-legend';
  header.append(title,hint,legend);
  const building=document.createElement('div');building.className='company-pixel-building';
  const skyline=document.createElement('div');skyline.className='company-pixel-skyline';
  const roof=document.createElement('div');roof.className='company-pixel-roof';
  const lobby=document.createElement('div');lobby.className='company-pixel-lobby';
  const elevator=document.createElement('div');elevator.className='company-pixel-elevator';
  elevator.setAttribute('aria-hidden','true');
  lobby.append(elevator);
  const hallway=document.createElement('div');hallway.className='company-pixel-hallway';
  const roomsElement=document.createElement('div');roomsElement.className='company-rpg-rooms';
  building.append(skyline,roof,lobby,hallway,roomsElement);
  const roomMap=new Map<string,Room>();
  const actors=new Map<string,HTMLElement>();
  root.replaceChildren(header,building);
  let visible=false;
  function setVisible(next:boolean):void {
    visible=next;root.dataset.paused=String(!visible||document.visibilityState==='hidden'||reducedMotion());
  }
  function ensureRoom(key:string,heading:string,kind:SceneKind):Room {
    let row=roomMap.get(key);
    if(row) {
      row.heading.textContent=heading;
      if(row.kind===kind)return row;
      row.element.remove();roomMap.delete(key);
    }
    const section=document.createElement('section');section.className=`company-rpg-room company-rpg-${kind}`;
    section.dataset.roomKey=key;
    const label=document.createElement('h3');label.textContent=heading;
    const stage=document.createElement('div');stage.className='company-pixel-stage';
    const art=document.createElement('canvas');art.className='company-pixel-floor';
    art.setAttribute('aria-hidden','true');
    paintCompanyRoom(art,kind,hash(key));
    const painting=document.createElement('span');painting.className='company-pixel-painting';
    painting.setAttribute('aria-hidden','true');
    const list=document.createElement('ul');list.className='company-rpg-actors';
    list.setAttribute('aria-label',heading);
    stage.append(art,painting,list);section.append(label,stage);
    roomsElement.append(section);
    row={element:section,list,heading:label,kind};roomMap.set(key,row);
    if(visible&&!reducedMotion())section.classList.add('company-pixel-new-room');
    return row;
  }
  function makeActor(seat:string):HTMLElement {
    const li=document.createElement('li');li.className='company-rpg-actor';li.dataset.seat=seat;
    const button=document.createElement('button');button.type='button';button.className='company-rpg-agent';
    button.addEventListener('click',()=>openInspector(seat));
    const sprite=document.createElement('canvas');sprite.className='company-rpg-pixel';
    sprite.setAttribute('aria-hidden','true');paintCompanyCharacter(sprite,hash(seat));
    const name=document.createElement('span');name.className='company-rpg-name';name.textContent=seat;
    const status=document.createElement('span');status.className='company-rpg-state';
    const task=document.createElement('span');task.className='company-rpg-task';
    const badge=document.createElement('span');badge.className='company-rpg-symbol';
    badge.setAttribute('aria-hidden','true');
    button.append(sprite,badge,name,status,task);li.append(button);
    const helpers=document.createElement('div');helpers.className='company-rpg-helpers';
    li.append(helpers);
    actors.set(seat,li);return li;
  }
  function badgeFor(state:CompanyRpgState):string{
    return state==='working'?'⌨':state==='approval-wait'?'!':state==='needs-ceo'?'!':
      state==='meeting-present'?'♬':state==='available-confirmed'?'☕':state==='review'?'✓':state==='shell-wait'?'⌛':'?';
  }
  return {
    setVisible,
    update(seats,observations,demo,layout=defaults):void {
      title.textContent=translate('Company RPG · live states only');
      hint.textContent=demo?translate('Synthetic example · not live worker status'):
        translate('Only broker-confirmed transitions move workers; unknown states remain unverified.');
      legend.textContent=translate('Choose a character to inspect its verified task and open its chat.');
      roof.textContent=translate('MARKS / PIXEL OFFICE');
      lobby.dataset.label=translate('Elevator');
      hallway.dataset.label=translate('Project corridor');
      const used=new Set<string>();
      const add=(id:string,name:string,kind:SceneKind):Room=>{used.add(id);return ensureRoom(id,name,kind);};
      // Every live project creates its own room. Closing its final ticket tears
      // down this view's room; an actual unassigned lot stays a garden.
      for(const area of layout.areas){
        const roleRoom=add(`area:${area.role}`,area.name,'department');
        if(!roleRoom.element.querySelector('.company-pixel-manager')){
          const manager=document.createElement('button');manager.type='button';manager.className='company-pixel-manager';
          const sprite=document.createElement('canvas');sprite.className='company-pixel-manager-sprite';
          sprite.setAttribute('aria-hidden','true');paintCompanyCharacter(sprite,hash(area.role));
          const label=document.createElement('span');label.textContent=area.displayName??area.role;
          manager.setAttribute('aria-label',`${area.displayName??area.role} · ${translate('Unverified / disconnected')}`);
          manager.append(sprite,label);
          manager.addEventListener('click',()=>openManager(area.role));
          roleRoom.element.append(manager);
        }
      }
      const projectIds=new Set<string>();
      for(const project of layout.projects){
        if(projectIds.has(project.id))continue;projectIds.add(project.id);
        add(`project:${project.id}`,project.title,'project');
      }
      add('common:desks',translate('Work desks'),'project');
      add('common:meeting',translate('Meeting room'),'meeting');
      add('common:rest',translate('Rest room'),'rest');
      add('common:attention',translate('Needs CEO'),'attention');
      add('common:offline',translate('Unverified / disconnected'),'offline');
      add('common:garden',translate('Garden · available project lot'),'garden');
      const bySeat=new Map(observations.map(row=>[row.seat,row]));
      const present=new Set(seats);
      for(const [seat,actor] of actors)if(!present.has(seat)){actor.remove();actors.delete(seat);}
      // Stable keyed capacity: one individual desk per configured seat, plus
      // individual, non-overlapping places in the shared rooms. A slot does
      // not move or change order as observation/ticket metadata updates.
      for(const key of ['common:desks','common:meeting','common:rest','common:attention','common:offline']){
        const list=roomMap.get(key)!.list;
        for(const seat of seats){
          if(list.querySelector<HTMLElement>(`[data-slot-seat="${seat}"]`))continue;
          const slot=document.createElement('li');
          slot.className='company-rpg-slot';
          slot.dataset.slotSeat=seat;
          const label=document.createElement('span');
          label.className='company-rpg-slot-label';
          label.textContent=layout.seatNames?.[seat]??seat;
          slot.append(label);
          list.append(slot);
        }
        for(const slot of [...list.querySelectorAll<HTMLElement>('.company-rpg-slot')]){
          if(!present.has(slot.dataset.slotSeat??''))slot.remove();
        }
      }
      for(const seat of present){
        const observation=bySeat.get(seat);
        const state=safeState(observation,demo);
        const visuallyIdle=observation?.visualRoom==='rest'&&state==='unverified'&&observation.source==='session';
        const visuallyCoordinating=observation?.visualRoom==='meeting'&&
          ['working','review','unverified'].includes(state)&&observation.source==='session';
        const room=visuallyIdle?'rest':visuallyCoordinating?'meeting':companyRpgRoom(state);
        const actor=actors.get(seat)??makeActor(seat);
        const previousKey=actor.closest<HTMLElement>('.company-rpg-room')?.dataset.roomKey;
        const computedKey=room==='desks'?'common:desks':`common:${room}`;
        // Changing metadata, project, or a visual-only hint may update the
        // animation in place, but cannot teleport an unchanged worker state.
        const key=actor.dataset.state===state && previousKey && roomMap.has(previousKey)
          ?previousKey:computedKey;
        const destination=roomMap.get(key)?.list.querySelector<HTMLElement>(`[data-slot-seat="${seat}"]`)
          ??roomMap.get('common:offline')!.list.querySelector<HTMLElement>(`[data-slot-seat="${seat}"]`)!;
        const previous=actor.parentElement;
        const moved=!!previous&&previous!==destination;
        const before=moved?actor.getBoundingClientRect():null;
        if(previous!==destination)destination.append(actor);
        actor.dataset.state=state;actor.dataset.source=demo?'demo':observation?.source??'unverified';
        actor.dataset.pose=room==='rest'?'rest':room==='meeting'?'meeting':room==='attention'?'approval':state==='working'?'typing':'idle';
        const nameNode=actor.querySelector<HTMLElement>('.company-rpg-name')!;
        nameNode.textContent=layout.seatNames?.[seat]??seat;
        const stateLabel=translate(state);
        const stateNode=actor.querySelector<HTMLElement>('.company-rpg-state')!;
        if(stateNode.textContent!==stateLabel)stateNode.textContent=stateLabel;
        const task=state==='working'&&['broker','session'].includes(observation?.source??'')&&!demo?observation?.taskTitle?.trim().slice(0,160):null;
        const taskNode=actor.querySelector<HTMLElement>('.company-rpg-task')!;
        if(taskNode.textContent!==(task??''))taskNode.textContent=task??'';
        const symbol=actor.querySelector<HTMLElement>('.company-rpg-symbol')!;
        if(symbol.textContent!==badgeFor(state))symbol.textContent=badgeFor(state);
        actor.querySelector<HTMLButtonElement>('button')!.setAttribute('aria-label',`${layout.seatNames?.[seat]??seat} · ${translate(state)}${task?` · ${task}`:''}`);
        const helpersContainer=actor.querySelector<HTMLElement>('.company-rpg-helpers')!;
        const visibleHelpers=(layout.helpersBySeat?.[seat]??[]).filter(row=>!row.archived).slice(0,5);
        const nextHelpers=JSON.stringify(visibleHelpers);
        if(helpersContainer.dataset.identity!==nextHelpers){
        helpersContainer.replaceChildren();
        helpersContainer.dataset.identity=nextHelpers;
        for(const helper of visibleHelpers){
          const item=document.createElement('span');item.className='company-rpg-helper';
          item.dataset.helperId=helper.id;item.dataset.level=helper.level;item.dataset.state=helper.state;
          item.title=`${helper.name} · ${helper.level} · ${helper.state}`;
          const mini=document.createElement('canvas');mini.className='company-rpg-helper-sprite';
          mini.setAttribute('aria-hidden','true');paintCompanyCharacter(mini,hash(`${seat}:${helper.id}`));
          const label=document.createElement('span');label.className='company-rpg-helper-name';label.textContent=helper.name;
          const caption=document.createElement('small');caption.textContent=`${helper.level} · ${helper.state}`;
          item.append(mini,label,caption);helpersContainer.append(item);
        }
        }
        if(moved&&before&&!reducedMotion()&&visible)move(actor,before,actor.getBoundingClientRect());
      }
      for(const [key,room] of roomMap){
        if(used.has(key))continue;
        room.element.remove();roomMap.delete(key);
      }
      // Room order follows current project/department identity; no event loop or
      // autonomous worker simulation is introduced by the visualization.
      const order=[...[...projectIds].map(id=>`project:${id}`),
        ...layout.areas.map(row=>`area:${row.role}`),
        'common:desks',
        'common:meeting','common:rest','common:attention','common:offline','common:garden'];
      let slot=0;
      for(const key of order){
        const room=roomMap.get(key);if(!room)continue;
        if(roomsElement.children.item(slot)!==room.element)
          roomsElement.insertBefore(room.element,roomsElement.children.item(slot));
        slot++;
      }
      setVisible(visible);
    }
  };
}
