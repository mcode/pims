import express from 'express';
const router = express.Router();
import { doctorOrder, orderSchema } from '../database/schemas/doctorOrderSchemas.js';
import axios from 'axios';
// XML Parsing Middleware used for NCPDP SCRIPT
import bodyParser from 'body-parser';
import bpx from 'body-parser-xml';
import { parseStringPromise } from 'xml2js';
import env from 'var';
import {
  buildRxStatus,
  buildRxFill,
  buildRxError,
  buildREMSInitiationRequest,
  buildREMSRequest
} from '../ncpdpScriptBuilder/buildScript.v2017071.js';
import { NewRx } from '../database/schemas/newRx.js';
import { medicationRequestToRemsAdmins } from '../database/data.js';
import {
  getConfig,
  updateConfig,
  getNCPDPEndpoint,
  getRxFillEndpoint
} from '../lib/pharmacyConfig.js';
import { getInventory, updateInventory } from '../lib/ppaInventory.js';

bpx(bodyParser);
router.use(
  bodyParser.xml({
    type: ['application/xml'],
    xmlParseOptions: {
      normalize: true,
      explicitArray: false
    }
  })
);
router.use(bodyParser.urlencoded({ extended: false }));

const XML2JS_OPTS = {
  explicitArray: false,
  trim: true,
  normalize: true,
  normalizeTags: true // <-- makes all tag names lower case
};

/**
 * Route: 'doctorOrders/api/getRx/pending'
 * Description: 'Returns all pending documents in database for PIMS'
 */
router.get('/api/getRx/pending', async (_req, res) => {
  const order = await doctorOrder.find({ dispenseStatus: 'Pending' });
  console.log('Database returned with new orders');
  res.json(order);
});

/**
 * Route: 'doctorOrders/api/getRx/approved'
 * Description: 'Returns all approved documents in database for PIMS'
 */
router.get('/api/getRx/approved', async (_req, res) => {
  const order = await doctorOrder.find({ dispenseStatus: 'Approved' });
  console.log('Database returned with approved orders');
  res.json(order);
});

/**
 * Route: 'doctorOrders/api/getRx/pickedUp'
 * Description: 'Returns all picked up documents in database for PIMS'
 */
router.get('/api/getRx/pickedUp', async (_req, res) => {
  const order = await doctorOrder.find({ dispenseStatus: 'Picked Up' });
  console.log('Database returned with picked up orders');
  res.json(order);
});

/**
 * Description: Process addRx / NewRx NCPDP message.
 */
export async function processNewRx(newRxMessageConvertedToJSON) {
  const newOrder = await parseNCPDPScript(newRxMessageConvertedToJSON);

  try {
    const newRx = new NewRx({
      prescriberOrderNumber: newRxMessageConvertedToJSON.Message.Header.PrescriberOrderNumber,
      serializedJSON: JSON.stringify(newRxMessageConvertedToJSON)
    });
    await newRx.save();
    console.log('Saved NewRx');
  } catch (error) {
    let errorStr = 'Could not store the NewRx';
    console.log(errorStr, error);
    return buildRxError(newRxMessageConvertedToJSON, errorStr);
  }

  try {
    await newOrder.save();
    console.log('DoctorOrder was saved');
  } catch (error) {
    let errorStr = 'ERROR! duplicate found, prescription already exists';
    console.log(errorStr, error);
    return buildRxError(errorStr);
  }

  const rxStatus = buildRxStatus(newRxMessageConvertedToJSON);
  console.log('Returning RxStatus');
  console.log(rxStatus);

  // If REMS drug, send REMSInitiationRequest per NCPDP spec
  if (isRemsDrug(newOrder)) {
    console.log('REMS drug detected - sending REMSInitiationRequest per NCPDP workflow');
    try {
      const initiationResponse = await sendREMSInitiationRequest(newOrder);

      if (initiationResponse) {
        const updateData = {
          remsNote: initiationResponse.remsNote
        };

        if (initiationResponse.caseNumber) {
          updateData.caseNumber = initiationResponse.caseNumber;
          console.log('Received REMS Case Number:', initiationResponse.caseNumber);
        }

        if (initiationResponse.remsPatientId) {
          console.log('Received REMS Patient ID:', initiationResponse.remsPatientId);
        }

        if (initiationResponse.status === 'CLOSED') {
          updateData.denialReasonCode = initiationResponse.reasonCode;
          console.log('REMSInitiation CLOSED:', initiationResponse.reasonCode);
        }

        await doctorOrder.updateOne({ _id: newOrder._id }, updateData);
        console.log('Updated order with REMSInitiation response');
      }
    } catch (error) {
      console.log('Error processing REMSInitiationRequest:', error);
    }
  }
  return rxStatus;
}

/**
 * Route: 'doctorOrders/api/addRx'
 * Description : 'Saves a new Doctor Order to db'
 */
router.post('/api/addRx', async (req, res) => {
  // Parsing incoming NCPDP SCRIPT XML to doctorOrder JSON
  const newRxMessageConvertedToJSON = req.body;
  console.log('processNewRx NCPDP SCRIPT message');
  console.log(JSON.stringify(req.body));
  const status = await processNewRx(newRxMessageConvertedToJSON);
  res.send(status);
  console.log('Sent Status/Error');
});

/**
 * Route: 'doctorOrders/api/updateRx/:id'
 * Description : 'Updates prescription based on mongo id, sends NCPDP REMSRequest for authorization'
 */
router.patch('/api/updateRx/:id', async (req, res) => {
  try {
    const order = await doctorOrder.findById(req.params.id).exec();
    console.log('Found doctor order by id! --- ', order);

    if (!order) {
      return res.status(404).send('Prescription not found');
    }

    const prescriberOrderNumber = order.prescriberOrderNumber;

    // Non-REMS drugs auto-approve
    if (!isRemsDrug(order)) {
      const newOrder = await doctorOrder.findOneAndUpdate(
        { _id: req.params.id },
        { dispenseStatus: 'Approved' },
        { returnDocument: 'after' }
      );
      res.send(newOrder);
      console.log('Non-REMS drug - auto-approved');
      return;
    }

    const saveVerification = update =>
      doctorOrder.findOneAndUpdate({ _id: order._id }, update, { returnDocument: 'after' });

    let ncpdpResponse = order.caseNumber ? await sendREMSRequest(order) : null;
    if (!order.caseNumber || ncpdpResponse?.reasonCode === 'EC') {
      const recovery = await recoverRemsCase(order);
      if (!recovery.caseNumber) {
        return res.send(await saveVerification(recovery));
      }

      order.caseNumber = recovery.caseNumber;
      ncpdpResponse = await sendREMSRequest(order);
    }

    if (!ncpdpResponse) {
      return res.send(
        await saveVerification({
          caseNumber: order.caseNumber,
          denialReasonCode: null,
          remsNote: REMS_UNAVAILABLE
        })
      );
    }

    // Update based on NCPDP response
    const updateData = {
      dispenseStatus: getDispenseStatus(order, ncpdpResponse)
    };

    let rxFillNote;

    if (ncpdpResponse.status === 'APPROVED') {
      updateData.authorizationNumber = ncpdpResponse.authorizationNumber;
      updateData.authorizationExpiration = ncpdpResponse.authorizationExpiration;
      updateData.caseNumber = ncpdpResponse.caseId;

      // Format approval note with ETASU summary
      let approvalNote = `APPROVED - Authorization: ${ncpdpResponse.authorizationNumber}, Expires: ${ncpdpResponse.authorizationExpiration}`;
      updateData.remsNote = approvalNote;
      updateData.denialReasonCode = null;
      console.log('APPROVED:', ncpdpResponse.authorizationNumber);

      rxFillNote = 'REMS Requirements Verified';
    } else if (ncpdpResponse.status === 'DENIED') {
      updateData.denialReasonCode = ncpdpResponse.reasonCode;
      updateData.remsNote = ncpdpResponse.remsNote;
      updateData.caseNumber = ncpdpResponse.caseId;
      console.log('DENIED:', ncpdpResponse.reasonCode);

      rxFillNote = updateData.remsNote;
    }

    // Send the RxFill message to the EHR
    if (rxFillNote) {
      try {
        const newRx = await NewRx.findOne({
          prescriberOrderNumber: prescriberOrderNumber
        });

        if (!newRx) {
          console.log('NewRx not found for RxFill');
        } else {
          await sendRxFill(newRx, prescriberOrderNumber, false, rxFillNote);
        }
      } catch (error) {
        console.log('Error in RxFill workflow:', error);
      }
    }

    res.send(await saveVerification(updateData));
    console.log('Updated order with NCPDP response');
  } catch (error) {
    console.log('Error verifying REMS prescription', error);
    return res.status(500).send('Could not verify the REMS prescription');
  }
});

/**
 * Route: 'doctorOrders/api/updateRx/:id/metRequirements'
 * Description : 'Updates prescription metRequirements based on mongo id'
 */
router.patch('/api/updateRx/:id/metRequirements', async (req, res) => {
  try {
    // Finding by id
    const order = await doctorOrder.findById(req.params.id).exec();
    console.log('Found doctor order by id! --- ', order);

    const guidanceResponse = await getGuidanceResponse(order);
    const metRequirements =
      guidanceResponse?.contained?.[0]?.['parameter'] || order.metRequirements;

    // Saving and updating
    const newOrder = await doctorOrder.findOneAndUpdate(
      { _id: req.params.id },
      { metRequirements },
      { returnDocument: 'after' }
    );

    res.send(newOrder);
    console.log('Updated order');
  } catch (error) {
    console.log('Error', error);
    return error;
  }
});

/**
 * Route: 'doctorOrders/api/updateRx/:id/pickedUp'
 * Description : 'Updates prescription dispense status to picked up and sends RxFill per NCPDP spec'
 */
router.patch('/api/updateRx/:id/pickedUp', async (req, res) => {
  let prescriberOrderNumber = null;
  try {
    const newOrder = await doctorOrder.findOneAndUpdate(
      { _id: req.params.id },
      { dispenseStatus: 'Picked Up' },
      { returnDocument: 'after' }
    );
    res.send(newOrder);
    prescriberOrderNumber = newOrder.prescriberOrderNumber;
    console.log('Updated dispense status to picked up');
  } catch (error) {
    console.log('Could not update dispense status', error);
    return error;
  }

  // Send RxFill per NCPDP spec to BOTH EHR and REMS Admin
  try {
    const newRx = await NewRx.findOne({
      prescriberOrderNumber: prescriberOrderNumber
    });

    if (!newRx) {
      console.log('NewRx not found for RxFill');
      return;
    }

    await sendRxFill(newRx, prescriberOrderNumber, true, 'Picked up');
  } catch (error) {
    console.log('Error in RxFill workflow:', error);
  }
});

/**
 * Route : 'doctorOrders/api/getRx/patient/:patientName/drug/:simpleDrugName`
 * Description : 'Fetches first available doctor order based on patientFirstName, patientLastName and patientDOB'
 */
router.get('/api/getRx/:patientFirstName/:patientLastName/:patientDOB', async (req, res) => {
  var searchDict = {
    patientFirstName: req.params.patientFirstName,
    patientLastName: req.params.patientLastName,
    patientDOB: req.params.patientDOB
  };

  if (req.query && Object.keys(req.query).length > 0) {
    for (const prop in req.query) {
      if (orderSchema.path(prop) != undefined) {
        searchDict[prop] = req.query[prop];
      }
    }
  }

  const prescription = await doctorOrder.findOne(searchDict).exec();
  console.log('Found doctor order');

  res.send(prescription);
});

/**
 * Description : 'Deletes all documents and prescriptions in PIMS'
 */
router.delete('/api/deleteAll', async (req, res) => {
  await doctorOrder.deleteMany({});
  console.log('All doctor orders deleted in PIMS!');
  await NewRx.deleteMany({});
  console.log("All NewRx's deleted in PIMS!");
  res.send([]);
});

const getRemsDrugConfig = order => {
  return medicationRequestToRemsAdmins.find(entry => {
    if (order.drugNdcCode && entry.ndc) {
      return order.drugNdcCode === entry.ndc;
    }

    if (order.drugRxnormCode && entry.rxnorm) {
      return Number(order.drugRxnormCode) === Number(entry.rxnorm);
    }

    return false;
  });
};

const isRemsDrug = order => {
  console.log(order);
  return Boolean(getRemsDrugConfig(order));
};

const getNcpdpEndpointForOrder = order => {
  if (getConfig().useIntermediary) {
    return getNCPDPEndpoint();
  }

  const remsDrug = getRemsDrugConfig(order);
  return remsDrug?.remsAdminNcpdpUrl || env.REMS_ADMIN_NCPDP;
};

/**
 * Get FHIR ETASU URL for the order
 * Used for GuidanceResponse calls (View ETASU)
 */
const getEtasuUrl = order => {
  let baseUrl;

  if (getConfig().useIntermediary) {
    baseUrl = env.INTERMEDIARY_FHIR_URL;
  } else {
    const remsDrug = getRemsDrugConfig(order);
    baseUrl = remsDrug?.remsAdminFhirUrl;
  }

  const etasuUrl = baseUrl + '/GuidanceResponse/$rems-etasu';
  return baseUrl ? etasuUrl : null;
};

/**
 * Get FHIR GuidanceResponse for ETASU requirements
 * Used by View ETASU button
 */
const getGuidanceResponse = async order => {
  const etasuUrl = getEtasuUrl(order);

  if (!etasuUrl) {
    return null;
  }

  const buildMedicationParameter = () => {
    let medicationCoding = [];

    if (order.drugNdcCode) {
      medicationCoding.push({
        system: 'http://hl7.org/fhir/sid/ndc',
        code: order.drugNdcCode,
        display: order.drugNames
      });
    }

    if (order.drugRxnormCode) {
      medicationCoding.push({
        system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
        code: order.drugRxnormCode,
        display: order.drugNames
      });
    } else {
      const remsDrug = getRemsDrugConfig(order);

      if (remsDrug && remsDrug.rxnorm) {
        medicationCoding.push({
          system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
          code: remsDrug.rxnorm.toString(),
          display: order.drugNames
        });
      }
    }

    return {
      name: 'medication',
      resource: {
        resourceType: 'Medication',
        id: order.prescriberOrderNumber,
        code: {
          coding: medicationCoding
        }
      }
    };
  };

  const buildPatientParameter = () => {
    const patientId = `${order.patientFirstName || 'patient'}-${order.patientLastName || ''}-${
      order.patientDOB || ''
    }`
      .replace(/[^A-Za-z0-9-.]/g, '-')
      .replace(/-+/g, '-');

    return {
      name: 'patient',
      resource: {
        resourceType: 'Patient',
        id: patientId,
        name: [
          {
            family: order.patientLastName,
            given: [order.patientFirstName].filter(Boolean),
            use: 'official'
          }
        ],
        birthDate: order.patientDOB
      }
    };
  };

  let parameters = [];
  if (order.caseNumber) {
    parameters.push({
      name: 'caseNumber',
      valueString: order.caseNumber
    });
  }

  if (!order.caseNumber || getConfig().useIntermediary) {
    parameters.push(buildPatientParameter(), buildMedicationParameter());
  }

  const body = {
    resourceType: 'Parameters',
    parameter: parameters
  };

  try {
    const response = await axios.post(etasuUrl, body, {
      headers: {
        'content-type': 'application/json'
      }
    });
    console.log('Retrieved FHIR GuidanceResponse', JSON.stringify(response.data, null, 4));
    console.log('URL', etasuUrl);
    const responseResource = response.data.parameter?.[0]?.resource;
    return responseResource;
  } catch (error) {
    console.log('Error fetching FHIR GuidanceResponse:', error.message);
    return null;
  }
};

/**
 * Send NCPDP RxFill to the EHR and REMS Administrator
 */
const sendRxFill = async (newRx, prescriberOrderNumber, dispensed, note) => {
  console.log('Sending RxFill per NCPDP workflow');

  const config = getConfig();
  const useIntermediary = config.useIntermediary;

  // send to the EHR
  const rxFillEhr = buildRxFill(newRx, true, dispensed, note);
  let endpoint = env.EHR_RXFILL_URL;

  if (useIntermediary) {
    endpoint = getRxFillEndpoint();
  }

  try {
    console.log(
      `Sending RxFill to EHR${useIntermediary ? ' (through Intermediary)' : ''}: ${endpoint}`
    );
    const ehrStatus = await axios.post(endpoint, rxFillEhr, {
      headers: {
        Accept: 'application/xml',
        'Content-Type': 'application/xml'
      }
    });
    console.log(
      `Sent RxFill to EHR${useIntermediary ? ' (through Intermediary)' : ''}, received status: `
    );
    console.log(ehrStatus.data);
  } catch (ehrError) {
    console.log(`Failed to send RxFill to EHR: ${ehrError.message}`);
  }

  // if dispensed, send to both EHR and REMS Admin
  if (dispensed) {
    // Send to REMS Admin (required by NCPDP spec for REMS drugs)
    const order = await doctorOrder.findOne({ prescriberOrderNumber });
    if (isRemsDrug(order)) {
      const rxFillRems = buildRxFill(newRx, false, dispensed, note);
      endpoint = getNcpdpEndpointForOrder(order);

      if (useIntermediary) {
        endpoint = getRxFillEndpoint();
      }

      try {
        console.log(
          `Sending RxFill to REMS Admin${
            useIntermediary ? ' (through Intermediary)' : ''
          }: ${endpoint}`
        );
        const remsAdminStatus = await axios.post(endpoint, rxFillRems, {
          headers: {
            Accept: 'application/xml',
            'Content-Type': 'application/xml'
          }
        });
        console.log(
          `Sent RxFill to REMS Admin${
            useIntermediary ? ' (through Intermediary)' : ''
          }, received status: `
        );
        console.log(remsAdminStatus.data);
      } catch (remsError) {
        console.log('Failed to send RxFill to REMS Admin:', remsError.message);
      }
    }
  }
};

const REMS_UNAVAILABLE = 'Could not reach the REMS Administrator';

async function recoverRemsCase(order) {
  const initiation = await sendREMSInitiationRequest(order);
  if (!initiation || initiation.status === 'CLOSED') {
    return {
      caseNumber: null,
      dispenseStatus: order.dispenseStatus === 'Picked Up' ? 'Picked Up' : 'Pending',
      denialReasonCode: initiation?.reasonCode ?? null,
      remsNote: initiation?.remsNote || REMS_UNAVAILABLE
    };
  }

  // REMSPatientID is a patient identifier. Resolve the case number by patient and medication.
  const guidance = await getGuidanceResponse({ ...order.toObject(), caseNumber: undefined });
  const caseNumber = guidance?.contained
    ?.find(resource => resource.resourceType === 'Parameters')
    ?.parameter?.find(parameter => parameter.name === 'case_number')?.valueString;
  return {
    caseNumber: caseNumber ?? null,
    denialReasonCode: caseNumber ? null : 'EC',
    remsNote: caseNumber ? null : 'Could not find the REMS case number for this prescription'
  };
}

function withCatalogNdc(newRx, order) {
  if (order.drugNdcCode) return newRx;
  const ndc = getRemsDrugConfig(order)?.ndc;
  if (!ndc) return newRx;

  const message = JSON.parse(newRx.serializedJSON);
  const medication = message.Message.Body.NewRx.MedicationPrescribed;
  medication.DrugCoded = { ...medication.DrugCoded, NDC: ndc };
  return { serializedJSON: JSON.stringify(message) };
}

/**
 * Send NCPDP REMSInitiationRequest to REMS Admin
 * Per NCPDP spec: Sent when prescription arrives to check REMS case status
 */
const sendREMSInitiationRequest = async order => {
  try {
    const newRx = await NewRx.findOne({
      prescriberOrderNumber: order.prescriberOrderNumber
    });

    if (!newRx) {
      console.log('NewRx not found for REMSInitiationRequest');
      return null;
    }

    const initiationRequest = buildREMSInitiationRequest(withCatalogNdc(newRx, order));
    console.log('Sending REMSInitiationRequest to REMS Admin');

    console.log(initiationRequest);

    const endpoint = getNcpdpEndpointForOrder(order);
    console.log(`Sending REMSInitiationRequest to: ${endpoint}`);

    const response = await axios.post(endpoint, initiationRequest, {
      headers: {
        Accept: 'application/xml',
        'Content-Type': 'application/xml'
      }
    });

    const parsedResponse = await parseStringPromise(response.data, XML2JS_OPTS);

    console.log('Received REMSInitiationResponse');
    console.log('Response:', response.data);

    return parseREMSInitiationResponse(parsedResponse);
  } catch (error) {
    console.log('Error sending REMSInitiationRequest:', error.message);
    return null;
  }
};

/**
 * Send NCPDP REMSRequest to REMS Admin for authorization
 * Per NCPDP spec: Sent at pickup time for authorization check
 */
const sendREMSRequest = async order => {
  try {
    const newRx = await NewRx.findOne({
      prescriberOrderNumber: order.prescriberOrderNumber
    });

    if (!newRx) {
      console.log('NewRx not found for REMSRequest');
      return null;
    }

    if (!order.caseNumber) {
      console.log('No case number - need REMSInitiationRequest first');
      return null;
    }

    const remsRequest = buildREMSRequest(withCatalogNdc(newRx, order), order.caseNumber);
    console.log('Sending REMSRequest to REMS Admin for case:', order.caseNumber);
    console.log(remsRequest);

    const endpoint = getNcpdpEndpointForOrder(order);
    console.log(`Sending REMSRequest to: ${endpoint}`);

    const response = await axios.post(endpoint, remsRequest, {
      headers: {
        Accept: 'application/xml',
        'Content-Type': 'application/xml'
      }
    });

    const parsedResponse = await parseStringPromise(response.data, XML2JS_OPTS);

    console.log('Received REMSResponse');
    console.log('Response:', response.data);
    return parseREMSResponse(parsedResponse);
  } catch (error) {
    console.log('Error sending REMSRequest:', error.message);
    return null;
  }
};

/**
 * Parse NCPDP REMSInitiationResponse per spec
 * Extracts case info, status, and requirements
 */
const parseREMSInitiationResponse = parsedXml => {
  const message = parsedXml?.message;
  const body = message?.body;
  const initResponse = body?.remsinitiationresponse;
  console.log(message);
  console.log(initResponse);

  if (!initResponse) {
    console.log('No REMSInitiationResponse found');
    return null;
  }

  const response = initResponse.response;
  const responseStatus = response?.responsestatus;

  // Check for Closed status (requirements not met)
  const closed = responseStatus?.closed;
  if (closed) {
    const reasonCode = closed.reasoncode;
    const remsNote = closed.remsnote || '';

    return {
      status: 'CLOSED',
      reasonCode: reasonCode,
      remsNote: remsNote
    };
  }

  // Extract case ID and patient ID from successful initiation
  const patient = initResponse.patient;
  const humanPatient = patient?.humanpatient;
  const identification = humanPatient?.identification;
  const remsPatientId = identification?.remspatientid;

  // Check if there's a case number in the response
  let caseNumber = null;
  const medication = initResponse.medicationprescribed;
  if (medication) {
    // Some implementations include case number in initiation success
    caseNumber = remsPatientId; // Often the case number is returned as patient ID
  }

  return {
    status: 'OPEN',
    remsPatientId: remsPatientId,
    caseNumber: caseNumber
  };
};

/**
 * Parse NCPDP REMSResponse per spec
 * Extracts authorization status, case ID, and NCPDP rejection code
 */
const parseREMSResponse = parsedXml => {
  const message = parsedXml?.message;
  const body = message?.body;
  const remsResponse = body?.remsresponse;
  console.log(message);
  console.log(remsResponse);

  if (!remsResponse) {
    console.log('No REMSResponse found');
    return null;
  }

  const response = remsResponse.response;
  const responseStatus = response?.responsestatus;

  // Check for APPROVED status
  const approved = responseStatus?.approved;
  if (approved) {
    const caseId = approved.remscaseid;
    const authNumber = approved.remsauthorizationnumber;
    const authPeriod = approved.authorizationperiod;
    const expiration = authPeriod?.expirationdate?.date;

    return {
      status: 'APPROVED',
      caseId: caseId,
      authorizationNumber: authNumber,
      authorizationExpiration: expiration,
      remsNote:
        'All REMS requirements have been met and verified. Authorization granted for dispensing.'
    };
  }

  // Check for DENIED status
  const denied = responseStatus?.denied;
  if (denied) {
    const caseId = denied.remscaseid;
    const reasonCode = denied.deniedreasoncode;
    const remsNote = denied.remsnote || '';

    return {
      status: 'DENIED',
      caseId: caseId,
      reasonCode: reasonCode,
      remsNote: remsNote
    };
  }

  return null;
};

/**
 * Determine dispense status based on NCPDP response
 */
const getDispenseStatus = (order, ncpdpResponse) => {
  // Non-REMS drugs auto-approve
  if (!ncpdpResponse) {
    if (order.dispenseStatus === 'Pending') return 'Approved';
    if (order.dispenseStatus === 'Picked Up') return 'Picked Up';
    return order.dispenseStatus;
  }

  // REMS drugs - check NCPDP response per spec
  if (ncpdpResponse.status === 'APPROVED') {
    return 'Approved';
  }

  if (order.dispenseStatus === 'Picked Up') {
    return 'Picked Up';
  }

  return 'Pending';
};

/**
 * Parse NCPDP SCRIPT NewRx to order format
 */
async function parseNCPDPScript(newRx) {
  // Parsing XML NCPDP SCRIPT from EHR
  const patient = newRx.Message.Body.NewRx.Patient;
  const prescriber = newRx.Message.Body.NewRx.Prescriber;
  const medicationPrescribed = newRx.Message.Body.NewRx.MedicationPrescribed;

  const incompleteOrder = {
    orderId: newRx.Message.Header.MessageID.toString(),
    caseNumber: newRx.Message.Header.AuthorizationNumber,
    prescriberOrderNumber: newRx.Message.Header.PrescriberOrderNumber,
    patientName: patient.HumanPatient.Name.FirstName + ' ' + patient.HumanPatient.Name.LastName,
    patientFirstName: patient.HumanPatient.Name.FirstName,
    patientLastName: patient.HumanPatient.Name.LastName,
    patientDOB: patient.HumanPatient.DateOfBirth.Date,
    patientCity: patient.HumanPatient.Address.City,
    patientStateProvince: patient.HumanPatient.Address.StateProvince,
    patientPostalCode: patient.HumanPatient.Address.PostalCode,
    patientCountry: patient.HumanPatient.Address.Country,
    doctorName:
      'Dr. ' +
      prescriber.NonVeterinarian.Name.FirstName +
      ' ' +
      prescriber.NonVeterinarian.Name.LastName,
    doctorContact: prescriber.NonVeterinarian.CommunicationNumbers.PrimaryTelephone?.Number,
    doctorID: prescriber.NonVeterinarian.Identification.NPI,
    doctorEmail: prescriber.NonVeterinarian.CommunicationNumbers.ElectronicMail,
    drugNames: medicationPrescribed.DrugDescription,
    simpleDrugName: medicationPrescribed.DrugDescription?.split(' ')[0],

    drugNdcCode:
      medicationPrescribed.DrugCoded.ProductCode?.Code ||
      medicationPrescribed.DrugCoded.NDC ||
      null,

    drugRxnormCode: medicationPrescribed.DrugCoded.DrugDBCode?.Code || null,
    selectedPharmacyId: newRx.Message.Header.To?._ || newRx.Message.Header.To,
    selectedPharmacyName:
      env.PHARMACY_NAME || newRx.Message.Header.To?._ || newRx.Message.Header.To,

    rxDate: medicationPrescribed.WrittenDate.Date,
    drugPrice: 200,
    quantities: medicationPrescribed.Quantity.Value,
    total: 1800,
    pickupDate: 'Tue Dec 13 2022',
    dispenseStatus: 'Pending'
  };

  if (incompleteOrder.drugNames === undefined || incompleteOrder.drugNames === 'undefined') {
    incompleteOrder.drugNames = incompleteOrder.drugNdcCode;
    incompleteOrder.simpleDrugName = incompleteOrder.drugNdcCode;
  }

  const metRequirements = isRemsDrug(incompleteOrder) ? [] : null;
  const order = new doctorOrder({ ...incompleteOrder, metRequirements });
  return order;
}

/**
 * Route: 'doctorOrders/api/config'
 * Description: 'Get current pharmacy configuration'
 */
router.get('/api/config', async (_req, res) => {
  const config = getConfig();
  console.log('Returning configuration:', config);
  res.json(config);
});

/**
 * Route: 'doctorOrders/api/config'
 * Description: 'Update pharmacy configuration'
 */
router.post('/api/config', async (req, res) => {
  const newConfig = updateConfig(req.body);
  console.log('Configuration updated:', newConfig);
  res.json(newConfig);
});

/**
 * Route: 'doctorOrders/api/inventory'
 * Description: Get current PPA inventory configuration for this pharmacy.
 */
router.get('/api/inventory', async (_req, res) => {
  res.json(getInventory());
});

/**
 * Route: 'doctorOrders/api/inventory'
 * Description: Replace current PPA inventory configuration for this pharmacy.
 */
router.patch('/api/inventory', async (req, res) => {
  try {
    const payload = Array.isArray(req.body) ? req.body : req.body?.inventory;
    const nextInventory = updateInventory(payload);
    res.json(nextInventory);
  } catch (error) {
    console.log('Failed to update inventory:', error.message);
    res.status(400).json({ error: error.message });
  }
});

export default router;
