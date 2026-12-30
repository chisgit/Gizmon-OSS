// Build-time mode markers keep the one shared reference resolver and accessible
// preview in client/references.js. Normal output strips annotations only;
// private beta removes repo-only blocks and emits their explicit alternatives.
export function referenceSource(source, privateBeta) {
  let repoBlocks=0;
  const result=source.replace(/\/\*@repo\*\/([\s\S]*?)\/\*@end-repo\*\/|\/\*@beta ([\s\S]*?)\*\//g,
    (_,repo,beta)=>{
      if(repo!==undefined) repoBlocks++;
      if(/\/\*@(?:repo|end-repo|beta)\b/.test(repo??beta))
        throw Error("Nested reference build-mode markers.");
      return privateBeta ? beta??"" : repo??"";
    });
  if (!repoBlocks || /\/\*@(?:repo|end-repo|beta)\b/.test(result))
    throw Error("Missing or unbalanced reference build-mode markers.");
  if (privateBeta && /projectUrl|dataset\.lookup|\/api\/references|github\.com/i.test(result.replace(/\\/g,"")))
    throw Error("Repository integration escaped the private-beta reference build.");
  return result;
}
