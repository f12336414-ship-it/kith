// Original, local editorial portraits. A stable profile id selects an illustration;
// name, role, model and task never determine appearance. These are AI identifiers,
// not photographs or inferred demographic attributes.
const palettes=[
  ['#d9eee6','#ad7157','#332d31','#39736d'],
  ['#e5e8fa','#dfac82','#45332f','#475883'],
  ['#f5e3ce','#aa6147','#232b31','#986d45'],
  ['#dcebf5','#e5bca1','#594238','#416e8a'],
  ['#e9e0f3','#855039','#29232d','#72618f'],
  ['#e6eddb','#c68c64','#49352e','#527c51'],
  ['#f4e1e0','#bf846f','#382c30','#9a575d'],
  ['#d8e8e8','#8f5c45','#272e2f','#3c7077'],
];
function hash(value){
  let h=2166136261;for(const ch of String(value??'')){h^=ch.codePointAt(0);h=Math.imul(h,16777619);}return h>>>0;
}
export function workerPortrait(id,size='md'){
  const seed=hash(id),[bg,skin,hair,shirt]=palettes[seed%palettes.length];
  const style=(seed>>>5)%5,eyes=(seed>>>10)%2,neckShade=skin;
  const hairstyles=[
    '<path d="M21 32c-4-13 3-22 15-22 13 0 20 9 16 23l-4-12c-7 4-11 3-16-2-3 5-6 7-11 8z"/>',
    '<path d="M19 32c-7-12 1-24 17-24s23 12 17 24l-4-11c-11 2-19-1-23-4-1 6-4 9-7 15z"/>',
    '<path d="M19 45c-5-12-5-24 2-31 6-7 24-8 30 0 7 9 6 20 2 31l-6 2-1-23c-6 1-14-2-20-7-1 6-4 10-4 15l1 15z"/>',
    '<path d="M20 34c-5-10-3-21 8-24 13-5 27 2 26 15l-3 8-3-12c-5-1-12-2-15-6-3 8-8 9-11 13z"/>',
    '<path d="M19 33c-6-11-2-18 4-21 2-6 10-7 14-5 6-3 14 1 16 6 6 2 7 11 1 20l-5-11c-7 4-15 2-18-3-3 4-7 6-10 7z"/>',
  ];
  return `<span class="worker-portrait worker-portrait-${size==='sm'?'sm':size==='lg'?'lg':'md'}" aria-hidden="true"><svg viewBox="0 0 72 72" width="72" height="72" focusable="false" role="presentation">
    <rect width="72" height="72" rx="17" fill="${bg}"/>
    <circle cx="53" cy="14" r="15" fill="#fff" opacity=".18"/>
    <path d="M5 72c2-15 12-22 24-23h14c12 1 22 8 24 23z" fill="${shirt}"/>
    <path d="M28 44h16v10c-2 7-14 7-16 0z" fill="${neckShade}"/>
    <ellipse cx="36" cy="31" rx="15" ry="20" fill="${skin}"/>
    <ellipse cx="21" cy="33" rx="3" ry="5" fill="${skin}"/><ellipse cx="51" cy="33" rx="3" ry="5" fill="${skin}"/>
    <g fill="${hair}">${hairstyles[style]}</g>
    <path d="M28 33h3m10 0h3" stroke="#2d2930" stroke-width="1.7" stroke-linecap="round"/>
    ${eyes?'<g fill="none" stroke="#45434a" stroke-width="1.25"><rect x="24" y="29.5" width="10" height="7.5" rx="2"/><rect x="38" y="29.5" width="10" height="7.5" rx="2"/><path d="M34 32h4"/></g>':''}
    <path d="M36 34l-1 5h2" fill="none" stroke="#59433b" opacity=".62" stroke-width="1" stroke-linejoin="round"/>
    <path d="M32 43q4 1 8 0" stroke="#59433b" opacity=".85" stroke-width="1.3" stroke-linecap="round" fill="none"/>
    <path d="M27 50l9 9 9-9 5 3-9 13-5-7-5 7-9-13z" fill="#fff" opacity=".42"/>
  </svg></span>`;
}
