/**
 * Stand-in for the `twilio` package default export, loaded in its place by
 * register_fakes.mjs. Records every outbound message in `twilioFake.sent`
 * and lets a test script the outcome (`twilioFake.onCreate`).
 */
export const twilioFake = {
  sent:        [],        // messages.create inputs, in order
  onCreate:    null,      // (input) => result | throws; default returns a SM sid
  purchased:   [],        // incomingPhoneNumbers.create inputs
  attached:    [],        // messaging service phoneNumbers.create inputs
  available:   [{ phoneNumber: "+15125550100" }],
  validateRequest: () => true,
  constructed: [],        // constructor args (credentials + options)
};
export function resetTwilio() {
  twilioFake.sent.length = 0; twilioFake.purchased.length = 0; twilioFake.attached.length = 0;
  twilioFake.constructed.length = 0; twilioFake.onCreate = null;
  twilioFake.available = [{ phoneNumber: "+15125550100" }];
  twilioFake.validateRequest = () => true;
}

let seq = 0;
function twilio(sid, secret, opts) {
  twilioFake.constructed.push({ sid, secret, opts });
  return {
    messages: {
      create: async (input) => {
        twilioFake.sent.push({ ...input });
        if (twilioFake.onCreate) return twilioFake.onCreate(input);
        return { sid: `SM${String(++seq).padStart(6, "0")}`, status: "queued" };
      },
    },
    availablePhoneNumbers: () => ({ local: { list: async () => twilioFake.available } }),
    incomingPhoneNumbers: { create: async (input) => { twilioFake.purchased.push(input); return { sid: `PN${++seq}`, phoneNumber: input.phoneNumber }; } },
    messaging: { v1: { services: () => ({ phoneNumbers: { create: async (input) => { twilioFake.attached.push(input); return {}; } } }) } },
  };
}
twilio.validateRequest = (...args) => twilioFake.validateRequest(...args);
export default twilio;
