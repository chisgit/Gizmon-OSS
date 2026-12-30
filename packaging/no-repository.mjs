// The private beta has no repository integration.
export function referenceDetails() {
  return Response.json({error:"Repository previews are disabled in this distribution."}, {status:404});
}
