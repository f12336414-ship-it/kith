/** Require the actual form control promised by the shared HTML, not an unchecked DOM cast.
 * @template {HTMLElement} T
 * @param {string} id @param {new () => T} ctor @returns {T}
 */
export function requiredControl(id,ctor){
  const element=document.getElementById(id);
  if(!(element instanceof ctor))throw Error('界面控件不匹配：'+id);
  return element;
}
