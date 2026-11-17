export const CANCELLATION_RESPONSES = Object.freeze(['abandoned', 'other_service', 'not_my_journey']);
export const CANCELLATION_COPY = Object.freeze({
  heading: 'What happened after the cancellation?',
  introduction: 'Confirm what happened to your whole journey, including any replacement travel.',
  abandoned: 'I abandoned the whole journey',
  other_service: 'I travelled on another service or route',
  not_my_journey: 'This was not my planned journey',
  acknowledgement: 'I did not travel any part of this journey, including on a replacement service.',
  save: 'Save cancellation response',
  abandonedSaved: 'Your abandoned-journey response is saved. Delai will check the appropriate cancellation compensation or ticket refund route. Claim sending remains subject to the operator connection and your permission.',
  otherServiceSaved: 'Your alternative travel response is saved. Delai needs the details of the service you actually used before it can assess any delay claim.',
  notMyJourneySaved: 'Your response is saved. This cancelled service will not be used to prepare an abandoned-journey claim.',
});
