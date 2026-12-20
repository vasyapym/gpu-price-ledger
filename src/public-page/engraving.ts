/** Original two-slot cooler study. All face geometry uses the same projection.
 * Self-contained SVG; namespace its IDs if placing multiple copies in one DOM. */
export const engraving = `<svg class="engraving" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 584 318" width="584" height="318" aria-hidden="true" focusable="false" fill="none" stroke-linecap="round" stroke-linejoin="round">
  <defs>
    <pattern id="gp-fins" width="6" height="27" patternUnits="userSpaceOnUse">
      <path d="M1 0V27" stroke="#85979a" stroke-width="1.1"/>
      <path d="M3 0V27" stroke="#30464d" stroke-width="1.5"/>
    </pattern>
    <pattern id="gp-pins" x="0" y="211" width="5.5" height="15" patternUnits="userSpaceOnUse" viewBox="0 0 5.5 15">
      <path d="M.8 0V12L2.6 13.5 4.4 12V0Z" fill="#d39b61"/>
    </pattern>
    <g id="gp-screw" stroke="#90a2a6">
      <circle r="3.7" fill="#101b20" stroke-width="1.1"/>
      <path d="M-1.6 0H1.6M0-1.6V1.6" stroke-width=".9"/>
    </g>
    <g id="gp-blade">
      <path d="M-7-22C-25-36-35-57-26-75Q-11-82 6-80C-4-64-3-46 10-29L7-22Q0-24-7-22Z" fill="#20343b" stroke="#90a4a8" stroke-width="1.2"/>
      <path d="M-23-71C-28-55-19-38-6-27" stroke="#49636a" stroke-width="1.1"/>
      <path d="M-24-75Q-10-81 4-79" stroke="#c9d1ce" stroke-width="1.45"/>
      <path d="M4-76Q-7-55 5-36" stroke="#667f85" stroke-width=".85"/>
    </g>
    <g id="gp-fan">
      <circle r="95" fill="#0b1317" stroke="#526970" stroke-width="1.2"/>
      <circle r="91" stroke="#bec9c7" stroke-width="1.75"/>
      <circle r="86.5" stroke="#3b5259" stroke-width="1.1"/>
      <path d="M-83-26A87 87 0 0 1 26-83M83 26A87 87 0 0 1-26 83" stroke="#82969a" stroke-width="1.1"/>
      <use href="#gp-blade"/>
      <use href="#gp-blade" transform="rotate(40)"/>
      <use href="#gp-blade" transform="rotate(80)"/>
      <use href="#gp-blade" transform="rotate(120)"/>
      <use href="#gp-blade" transform="rotate(160)"/>
      <use href="#gp-blade" transform="rotate(200)"/>
      <use href="#gp-blade" transform="rotate(240)"/>
      <use href="#gp-blade" transform="rotate(280)"/>
      <use href="#gp-blade" transform="rotate(320)"/>
      <circle r="25" fill="#15272d" stroke="#c0ccca" stroke-width="1.65"/>
      <circle r="20.8" stroke="#516970" stroke-width="1.1"/>
      <circle r="16.8" stroke="#344d55" stroke-width=".9"/>
      <path d="M-13-13A18.4 18.4 0 0 1 13-13" stroke="#8da1a6" stroke-width="1"/>
      <path d="M-6 0H6M0-6V6" stroke="#58737a" stroke-width=".85"/>
    </g>
  </defs>
  <g transform="matrix(1 -.12 .14 .88 58 96)">
    <g stroke="#455c63" stroke-width="1">
      <path d="M-53 0H-31M-42-11V11M434-31H475M459-41V-19M477 200H489M483 190V210"/>
      <path d="M-29 220H67M316 220H468M85 229V241M294 229V241" stroke-dasharray="4 5"/>
    </g>
    <!-- Rear plate and its small return lip. -->
    <path d="M-23-28H405L432-18V161L416 175H-23Z" fill="#101d22" stroke="#71878e" stroke-width="1.5"/>
    <path d="M-23-28H405L432-18H-17Z" fill="#23343b" stroke="#a4b4b6" stroke-width="1.5"/>
    <path d="M18-23H182M250-23H394" stroke="#637a80" stroke-width="1.1"/>
    <!-- Fin packs exposed between the backplate and the shroud. -->
    <path d="M-17-18H429L458 4H8Z" fill="#0c171b" stroke="#627980" stroke-width="1.2"/>
    <g transform="matrix(1 0 1.18 1 -15 -18)">
      <path d="M12 1H173V21H12ZM191 1H281V21H191ZM309 1H429V21H309Z" fill="url(#gp-fins)" stroke="#71858a" stroke-width=".8"/>
      <path d="M176 1H187V21H176ZM285 1H305V21H285Z" fill="#2e4249" stroke="#879ba0" stroke-width="1"/>
    </g>
    <path d="M21-11H125Q134-11 143-4L147 0M213-12H251L263-3H270M328-11H402" stroke="#a7b7b7" stroke-width="2.4"/>
    <path d="M23-8H125Q132-8 139-2M329-8H404" stroke="#364c53" stroke-width="1.1"/>
    <!-- Recessed auxiliary power socket on the upper edge. -->
    <g transform="matrix(1 0 1.18 1 278 -18)">
      <path d="M0 0H38V17H0Z" fill="#0b1317" stroke="#b5c3c3" stroke-width="1.15"/>
      <path d="M3 3H9V7H3ZM12 3H18V7H12ZM21 3H27V7H21ZM30 3H36V7H30ZM3 10H9V14H3ZM12 10H18V14H12ZM21 10H27V14H21ZM30 10H36V14H30Z" fill="#2d434b" stroke="#6b858b" stroke-width=".75"/>
      <path d="M14 0V-3H24V0" stroke="#b5c3c3" stroke-width="1"/>
    </g>
    <!-- Expansion bracket: folded tab, slots and port cutouts. -->
    <path d="M-32-37H-13L9-18V209L-2 221H-17V4L-32-8Z" fill="#1c2d33" stroke="#adbdbe" stroke-width="1.8"/>
    <path d="M-32-37H-13L-2-27H-22Z" fill="#34474e" stroke="#ced5d1" stroke-width="1.5"/>
    <path d="M-25-33H-16M-17 4L8 22M-17 202H8M-10 211V218" stroke="#738a90" stroke-width="1.3"/>
    <path d="M-11 21V58M-5 25V62M1 29V66M-11 153V184M-5 157V188M1 161V192" stroke="#98a9aa" stroke-width="2.2"/>
    <path d="M-12 73L2 81V97L-12 89ZM-12 100L2 108V124L-12 116ZM-12 127L2 135V149L-12 141Z" fill="#0b1317" stroke="#84999e" stroke-width="1.4"/>
    <!-- PCB edge, two keyed runs of gold contacts, and retention hook. -->
    <path d="M17 184H430V209H318L312 216H305V226H292V217H72V208H17Z" fill="#17292d" stroke="#7b9395" stroke-width="1.4"/>
    <path d="M80 208V226H119V208M129 208V226H288V208" fill="#392e23" stroke="#d39b61" stroke-width="1.2"/>
    <path d="M82 211H118V225H82ZM130 211H287V225H130Z" fill="url(#gp-pins)"/>
    <path d="M124 209V218M325 204H402" stroke="#587177" stroke-width="1.2"/>
    <path d="M81 209H118M130 209H287" stroke="#e8b57c" stroke-width="1.15"/>
    <!-- End wall and chamfered front. -->
    <path d="M429-18L455 1 470 17V178L453 199 428 174Z" fill="#17282e" stroke="#879ca0" stroke-width="1.5"/>
    <path d="M444 6V166L460 181M450 13V160L464 173" stroke="#4f686e" stroke-width="1.2"/>
    <path d="M11 0H443L462 18V179L442 199H19L3 183V12Z" fill="#142329" stroke="#d0d6d1" stroke-width="2"/>
    <path d="M11 13L21 5H81L63 19 28 53 10 66ZM10 135L30 149 69 187 81 194H22L10 182ZM383 5H440L456 21V65L437 49 411 22ZM455 134V176L438 193H384L402 180 435 150Z" fill="#203239" stroke="#647d84" stroke-width="1.1"/>
    <path d="M87 6H154M311 6H378M87 193H154M311 193H378" stroke="#9aacaf" stroke-width="1.4"/>
    <path d="M174 5H289L265 20 247 48 240 81H224L216 48 198 20ZM174 194H289L265 179 247 151 240 118H224L216 151 198 179Z" fill="#1c3037" stroke="#506a71" stroke-width="1.2"/>
    <path d="M210 10L226 34 232 61 238 34 254 10M210 189L226 165 232 138 238 165 254 189" stroke="#91a4a7" stroke-width="1.3"/>
    <path d="M223 10H241M223 189H241M232 81V118" stroke="#5f777d" stroke-width="1.2"/>
    <use href="#gp-fan" transform="translate(119 99.5)"/>
    <use href="#gp-fan" transform="translate(345 99.5) rotate(17)"/>
    <use href="#gp-screw" x="21" y="15"/>
    <use href="#gp-screw" x="21" y="184"/>
    <use href="#gp-screw" x="442" y="15"/>
    <use href="#gp-screw" x="442" y="184"/>
    <use href="#gp-screw" x="232" y="99.5"/>
    <path d="M14 76V123M450 76V123" stroke="#83999d" stroke-width="1.3"/>
    <path d="M9 86H18M9 94H18M9 102H18M9 110H18M446 86H455M446 94H455M446 102H455M446 110H455" stroke="#486169" stroke-width="1.1"/>
    <path d="M21 0H443L462 18M3 183L19 199H72" stroke="#e0e1d9" stroke-width="1.6"/>
  </g>
</svg>`;
