// The two plots share a calendar axis and cursor. All values come from the
// confirmed ledger; changing a chart window never edits the record filters.
const LedgerCharts = (() => {
  let range = 'all', data, views = [], expanded = false;
  const tone = n => n >= .005 ? 'pos' : n <= -.005 ? 'neg' : '';
  const signed = n => (n >= .005 ? '+' : '') + formatLedgerMoney(n);
  const day = 86400000;

  function setProfit(selector,n) {
    const el = $(selector);
    el.className = tone(n);
    el.textContent = signed(n);
  }
  function showPoint(index) {
    if (!data) return;
    const point = data.points[index];
    for (const el of document.querySelectorAll('.ledger-cursor-date')) el.textContent = point.date;
    $('#ledgerChartValue').textContent = formatLedgerMoney(point.value);
    $('#ledgerChartPaid').textContent = formatLedgerMoney(point.invested);
    $('#ledgerChartNet').textContent = formatLedgerMoney(point.netPaid);
    setProfit('#ledgerChartProfit',point.profit);
    for (const view of views) view.show(index,point);
  }

  // Use calendar distances (a midweek trade is not another whole week).
  // Keep missing prices as gaps, and draw contributions to principal as steps.
  function plot(el,fields) {
    const points = data.points, last = points.length-1;
    const values = points.flatMap(p=>fields.map(f=>p[f])).filter(Number.isFinite);
    el.replaceChildren();
    el.tabIndex = values.length ? 0 : -1;
    if (!values.length) {
      el.removeAttribute('role');
      for (const name of ['aria-valuemin','aria-valuemax','aria-valuenow','aria-valuetext']) el.removeAttribute(name);
      el.textContent = data.unknownCost ? '填写期初成本或启用完整历史成交后可查看收益。' : '此期间没有可用估值。';
      return;
    }
    el.setAttribute('role','slider');
    el.setAttribute('aria-valuemin','1');
    el.setAttribute('aria-valuemax',String(points.length));
    const w=el.clientWidth, h=el.clientHeight, top=12, bottom=h-30;
    const lo=Math.min(...values),hi=Math.max(...values);
    // A focused scale makes short windows readable even for a mature account.
    const pad=Math.max((hi-lo)*.08,Math.max(Math.abs(lo),Math.abs(hi))*.005,.02);
    const low=lo>=0 ? Math.max(0,lo-pad) : lo-pad;
    const high=hi<=0 ? Math.min(0,hi+pad) : hi+pad;
    const rough=(high-low || .04)/4, unit=10**Math.floor(Math.log10(rough));
    const step=Math.max(.01,([1,2,2.5,5,10].find(n=>n*unit>=rough)||10)*unit);
    const min=Math.floor(low/step)*step, max=Math.ceil(high/step)*step || (min===0 ? step*4 : 0);
    const y=v=>bottom-(v-min)/(max-min)*(bottom-top);
    const labels=[];
    for(let i=0;i<=Math.round((max-min)/step);i++) {
      const v=min+i*step, text=step>=10000 && v!==0 ? +(v/10000).toFixed(2)+'万' : (+v.toFixed(3)).toLocaleString('en-US');
      labels.push({v,text});
    }
    const left=Math.max(...labels.map(l=>l.text.length))*7+15, right=w-8;
    const start=Date.parse(data.from), span=Date.parse(data.end)-start;
    const x=t=>span ? left+(right-left)*(t-start)/span : (left+right)/2;
    const xs=points.map(p=>x(Date.parse(p.date)));
    const grid=labels.map(({v,text})=>`<path class="lc-grid ${Math.abs(v)<.001?'lc-zero':''}" d="M${left} ${y(v)}H${right}"/>
      <text x="${left-9}" y="${y(v)+4}" text-anchor="end">${text}</text>`).join('');
    const intervals=span ? Math.max(1,Math.min(5,Math.floor((right-left)/90),span/day)) : 0;
    let axis='';
    for(let i=0;i<=intervals;i++) {
      const t=start+Math.round(span/day*i/(intervals||1))*day;
      const iso=new Date(t).toISOString().slice(0,10);
      const text=span>=365*day ? iso.slice(0,7) : iso.slice(5).replace('-','/');
      const anchor=!span?'middle':!i?'start':i===intervals?'end':'middle';
      axis+=`<text x="${x(t)}" y="${h-7}" text-anchor="${anchor}">${text}</text>`;
    }
    const curves=fields.map(field=>{
      let d='', connected=false;
      const dots=[];
      points.forEach((p,i)=>{
        if (!Number.isFinite(p[field])) {connected=false;return;}
        const X=xs[i].toFixed(2), Y=y(p[field]).toFixed(2);
        d+=!connected ? 'M'+X+' '+Y : field==='invested' ? 'H'+X+'V'+Y : 'L'+X+' '+Y;
        if (points.length<=12 || (!connected && !Number.isFinite(points[i+1]?.[field]))) {
          dots.push(`<circle cx="${X}" cy="${Y}" r="2.3"/>`);
        }
        connected=true;
      });
      return `<g class="lc-${field}"><path class="lc-line" d="${d}"/>${dots.join('')}</g>`;
    }).reverse().join('');
    const zero=Math.min(h,Math.max(0,y(0)));
    const marks=fields[0]==='profit' ?
      `<defs><clipPath id="lcLoss"><rect y="${zero}" width="${w}" height="${h}"/></clipPath></defs>
       <g class="pos">${curves}</g><g class="neg" clip-path="url(#lcLoss)">${curves}</g>` : curves;
    el.innerHTML=`<svg aria-hidden="true" viewBox="0 0 ${w} ${h}">${grid}${axis}${marks}
      <g class="lc-cursor"><path d="M0 ${top}V${bottom}"/>${fields.map(f=>`<circle class="lc-${f}" r="4.3"/>`).join('')}</g></svg>`;
    const cursor=el.querySelector('.lc-cursor'), circles=cursor.querySelectorAll('circle');
    return {
      el, xs,
      show(i,p) {
        el.setAttribute('aria-valuenow',String(i+1));
        el.setAttribute('aria-valuetext',p.date+' '+(fields[0]==='profit' ? '累计收益 '+signed(p.profit)+'，净投入 '+formatLedgerMoney(p.netPaid) :
          '总市值 '+formatLedgerMoney(p.value)+'，累计投入 '+formatLedgerMoney(p.invested)));
        cursor.setAttribute('transform','translate('+xs[i]+' 0)');
        cursor.classList.toggle('is-latest',i===last);
        circles.forEach((c,k)=>{
          const v=p[fields[k]];
          c.style.display=Number.isFinite(v)?'':'none';
          if (Number.isFinite(v)) c.setAttribute('cy',y(v));
          if (fields[k]==='profit') c.setAttribute('class',tone(v));
        });
      }
    };
  }
  function draw() {
    if (!data || !$('#ledgerGrowth').clientWidth) return;
    views=[plot($('#ledgerGrowth'),['value','invested']),plot($('#ledgerProfitPlot'),['profit'])].filter(Boolean);
    showPoint(data.points.length-1);
  }
  function contributions() {
    const rows=data.contributions, max=Math.max(.01,...rows.map(r=>Math.abs(r.profit||0)));
    const ranked=rows.filter(r=>!r.incomplete);
    const limited=rows.length>8 && !expanded;
    const shown=limited && ranked.length>6 ? [...ranked.slice(0,3),...ranked.slice(-3)] : limited ? rows.slice(0,6) : rows;
    $('#ledgerContributors').innerHTML=shown.map(r=>{
      const pct=Math.abs(r.profit||0)/max*50;
      return `<li class="${tone(r.profit)}">
        <div><b>${esc(r.id)}</b><span>${esc(A[r.id]?.cn||'')}</span></div>
        <div class="ledger-bar" aria-hidden="true"><i style="width:${pct}%;${r.profit<0?'right':'left'}:50%"></i></div>
        <strong>${signed(r.profit)}</strong></li>`;
    }).join('');
    const more=$('#ledgerMoreContributors');
    more.hidden=rows.length<=8;
    more.setAttribute('aria-expanded',String(expanded));
    more.textContent=limited ? '查看全部 '+rows.length+' 个标的' : '收起';
    setProfit('#ledgerIntervalProfit',data.intervalProfit);
    const note=$('#ledgerContributionNote');
    note.textContent=[
      !rows.length && '此期间没有持仓或成交。',
      limited && (ranked.length>6 ? '仅显示排名最前和最后的各 3 个标的。' : '仅显示前 6 个标的。'),
      rows.some(r=>r.estimated) && '部分金额按参考市值或成交额分摊。',
      rows.some(r=>r.incomplete) && '缺少成本或报价的标的显示为「—」。'
    ].filter(Boolean).join('');
    note.hidden=!note.textContent;
  }
  function render(book) {
    const panel=$('#ledgerCharts'), body=$('#ledgerChartBody'), message=$('#ledgerChartMessage');
    const hasData=book && (book.positions.length || book.entries.some(e=>e.trades?.length) || book.usePast);
    data=null; views=[];
    panel.hidden=!hasData;
    if (hasData) {
      const result=Ledger.history(book,{
        dates:D.dates,
        priceAt:(id,i)=> {
          const asset=D.assets[id];
          if (!asset || D.dates[i]<asset.actualFirst || (asset.spliceWeek && D.dates[i]<asset.spliceWeek)) return null;
          return P(id,i);
        },
        currentPrice:px
      },range);
      message.textContent=result.error||'';
      message.hidden=!result.error;
      if (!result.error) data=result;
    }
    body.hidden=$('#ledgerRange').hidden=!data;
    $('#ledgerChartPeriod').textContent=data ? (data.from===data.end ? data.end : data.from+' 至 '+data.end)+' · USD' : '';
    if (!data) {
      for (const id of ['ledgerGrowth','ledgerProfitPlot','ledgerContributors','ledgerChartValue','ledgerChartPaid','ledgerChartProfit','ledgerChartNet','ledgerIntervalProfit']) {
        $('#'+id).replaceChildren();
      }
      return;
    }
    const note=$('#ledgerChartNote');
    note.textContent=[
      data.points.length===1 && '当前只有一个估值日，新增行情或成交后将显示连线。',
      data.unknownCost && '期初成本待填写，累计投入和累计收益暂不可用。',
      data.points.some(p=>p.value==null) && '缺少历史报价的日期已留空。',
      S.fxManual && '期末人民币持仓按手动汇率折算，历史使用当周汇率。'
    ].filter(Boolean).join('');
    note.hidden=!note.textContent;
    contributions();
    draw();
  }
  function bind() {
    segBind('#ledgerRange',button=>{
      range=button.dataset.v;
      expanded=false;
      if (data) render(S.ledger);
    });
    $('#ledgerMoreContributors').onclick=()=>{ expanded=!expanded; contributions(); };
    for (const el of document.querySelectorAll('.ledger-plot')) {
      const inspect=event=>{
        const view=views.find(v=>v.el===el);
        if (!view) return;
        const x=event.clientX-el.getBoundingClientRect().left;
        const index=view.xs.reduce((best,v,i)=>Math.abs(v-x)<Math.abs(view.xs[best]-x)?i:best,0);
        showPoint(index);
      };
      el.onpointerdown=inspect;
      el.onpointermove=inspect;
      el.onpointerleave=e=>{if (data && e.pointerType==='mouse') showPoint(data.points.length-1);};
      el.onblur=()=>{if (data) showPoint(data.points.length-1);};
      el.onkeydown=event=>{
        if (!data) return;
        const i=Number(el.getAttribute('aria-valuenow'))-1, last=data.points.length-1;
        const next={ArrowLeft:i-1,ArrowDown:i-1,ArrowRight:i+1,ArrowUp:i+1,Home:0,End:last}[event.key];
        if (next==null) return;
        event.preventDefault();
        showPoint(Math.min(last,Math.max(0,next)));
      };
    }
    new ResizeObserver(draw).observe($('#ledgerGrowth'));
  }
  return {bind,render};
})();
