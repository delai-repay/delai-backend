// A catalogue entry is not an approved unattended integration.
// New providers must implement this contract and pass the replay/receipt tests.
export const CONNECTOR_CONTRACT_VERSION = 'delai-operator-v1';
export function getConnectorCapabilities(operatorKey) {
  return Object.freeze({ version:CONNECTOR_CONTRACT_VERSION,operatorKey,
    preparationAvailable:operatorKey==='greater_anglia',
    unattendedSubmission:false, verifiedOutcomeFeed:false, verifiedPaymentFeed:false,
    ongoingAuthorityAccepted:false,
    supportedTicketTypes:operatorKey==='greater_anglia'?['Annual season ticket']:[],
    status:operatorKey==='greater_anglia'?'browser_preparation_security_check_required':'integration_pending',
  });
}
export function assertConnectorReceipt(result,{claimId,requestId}) {
  if(result?.claimId!==claimId || result?.requestId!==requestId || result?.status!=='received' ||
     typeof result.operatorReference!=='string' || !result.operatorReference.trim()) {
    const error=new Error('Operator receipt is uncertain. Reconcile the request before another submission.');
    error.code='operator_receipt_uncertain';throw error;
  }
  return {claimId,requestId,operatorReference:result.operatorReference.trim(),status:'received'};
}
