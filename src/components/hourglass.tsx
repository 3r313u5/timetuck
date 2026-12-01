// Lámina vectorial. Las dos mitades comparten el perfil de una copa de vidrio.
const stations = Array.from({ length: 28 }, (_, i) => {
  const t = i / 27;
  return { y: 29 + t * 88, r: 3 + 54 * Math.pow((1 + Math.cos(Math.PI * t)) / 2, 0.94) };
});
function meridian(angle: number, lower: boolean) {
  return stations.map(({ y, r }, i) => (i ? "L" : "M") + (r * Math.cos(angle)).toFixed(2) + "," +
    ((lower ? 234 - y : y) + r * Math.sin(angle) * 0.19).toFixed(2)).join(" ");
}
export function Hourglass() {
  return <svg className="hourglass" viewBox="0 0 420 252" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="glass" x2="1" y2=".3" gradientUnits="objectBoundingBox">
        <stop stopColor="#574c80"/><stop offset=".22" stopColor="#25243e"/><stop offset=".55" stopColor="#403c5a"/><stop offset=".83" stopColor="#201f35"/><stop offset="1" stopColor="#afa1d0"/>
      </linearGradient>
      <linearGradient id="sand"><stop stopColor="#769455"/><stop offset=".25" stopColor="#c5ef90"/><stop offset=".68" stopColor="#91b770"/><stop offset="1" stopColor="#536f4c"/></linearGradient>
      <linearGradient id="rim"><stop stopColor="#777187"/><stop offset=".27" stopColor="#ddcfee"/><stop offset=".54" stopColor="#7b7496"/><stop offset=".8" stopColor="#3a374d"/><stop offset="1" stopColor="#9b91ab"/></linearGradient>
      <pattern id="grain" width="4" height="3" patternUnits="userSpaceOnUse"><circle cx=".8" cy=".7" r=".55" fill="#273825"/><circle cx="3" cy="2.5" r=".4" fill="#edf8ad"/></pattern>
      <path id="vessel" d="M-57 29C-60 70 -40 84 -12 106Q0 117 -12 128C-40 150 -60 164 -57 205A57 11 0 0 0 57 205C60 164 40 150 12 128Q0 117 12 106C40 84 60 70 57 29Z"/>
      <path id="pile" d="M-54 193Q-34 187 -8 167Q0 159 8 168Q33 189 54 193L56 205Q0 224 -56 205Z"/>
      <path id="upperSand" d="M-44 76Q-1 67 44 76Q31 92 12 104Q1 113 0 122Q-1 113 -12 104Q-32 89 -44 76Z"/>
    </defs>
    <g fill="none" stroke="#958eaf" strokeWidth=".8">
      <ellipse cx="221" cy="134" rx="166" ry="61" transform="rotate(-18 221 134)" strokeDasharray="2 5" opacity=".65"/>
      <path d="M59 188l33-14h28m181-121h27l29-15" opacity=".8"/>
      <circle cx="357" cy="38" r="2"/><circle cx="59" cy="188" r="2"/>
      <path d="M83 47h8m-4-4v8m250 140h8m-4-4v8" opacity=".85"/>
    </g>
    <g transform="translate(222 8) rotate(13 0 117)">
      <use href="#vessel" fill="url(#glass)" stroke="#b1a6c8" strokeWidth="1.5"/>
      {[false,true].map(lower => <g key={String(lower)} fill="none" stroke="#beafd8">
        {stations.filter((_,i) => i % 2 === 0).map(({y,r}) => <ellipse key={y} cx="0" cy={lower ? 234-y : y} rx={r} ry={r*.19} strokeWidth=".55" opacity=".47"/>)}
        {Array.from({ length: 19 }, (_,i) => <path key={i} d={meridian(Math.PI * i / 18, lower)} strokeWidth=".65" opacity=".62"/>)}
      </g>)}
      {["upperSand","pile"].map(id => <g key={id}><use href={"#"+id} fill="url(#sand)"/><use href={"#"+id} fill="url(#grain)"/></g>)}
      <ellipse cy="76" rx="44" ry="6.3" fill="#cee99b"/><ellipse cy="76" rx="44" ry="6.3" fill="url(#grain)"/>
      <path d="M0 119v44" stroke="#cbef95" strokeDasharray="2 2"/>
      {[24,204].map(y => <g key={y}><path d={`M-62 ${y}v6a62 12 0 0 0 124 0v-6Z`} fill="url(#rim)" stroke="#b3a5c4" strokeWidth=".8"/>
        <ellipse cy={y} rx="62" ry="12" fill={y===24?"#4c465e":"url(#rim)"} stroke="#d6c6e7"/>
        <ellipse cy={y} rx="54" ry="8" fill={y===24?"#252436":"#615c74"} stroke="#b9aacb" strokeWidth=".8"/>
      </g>)}
    </g>
  </svg>;
}
