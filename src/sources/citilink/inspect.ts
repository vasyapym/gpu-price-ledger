import {
  asRecord,
  boundedScalar,
  type CaptureInspector,
  type InspectionIssue,
} from '../capture-inspect.js';

export const inspectCitilinkCapture: CaptureInspector = ({ doc }) => {
  const issues: InspectionIssue[] = [];
  const nextScripts = doc.scripts.filter((script) => script.id === '__NEXT_DATA__');
  const nextData = nextScripts.length === 1;
  if (nextScripts.length > 1) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__ duplicate' });
  if (!nextData) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__' });
  let productId: string | null = null;
  let selectedCityId: string | null = null;
  let selectedCityName: string | null = null;
  let productPriceCurrentPresent: boolean | null = null;
  let regionStatus: string | null = null;
  let productBasePresent = false;
  let cityPresent = false;
  const script = nextScripts[0];

  if (script) {
    try {
      const parsed = JSON.parse(script.text) as unknown;
      const initialState = asRecord(asRecord(asRecord(parsed)?.props)?.initialState);
      const city = asRecord(
        asRecord(asRecord(asRecord(initialState?.layoutMain)?.cityList)?.payload)?.city,
      );
      const productBase = asRecord(
        asRecord(asRecord(asRecord(asRecord(initialState?.productPage)?.productHeader)?.payload)?.productBase),
      );
      productBasePresent = productBase !== null;
      cityPresent = city !== null;
      if (productBase) {
        productId = boundedScalar(productBase.id, 32);
        const price = asRecord(productBase.price);
        productPriceCurrentPresent = price ? Object.hasOwn(price, 'current') : false;
      }
      if (city) {
        selectedCityId = boundedScalar(city.id ?? city.spaceId, 32);
        selectedCityName = boundedScalar(city.name, 128);
        regionStatus =
          selectedCityId === 'msk_cl' && selectedCityName === 'Москва' ? 'verified' : 'invalid';
      }
      if (!productBase) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'props.initialState.productPage.productHeader.payload.productBase' });
      if (!city) issues.push({ code: 'REGION_EVIDENCE_MISSING', locator: 'props.initialState.layoutMain.cityList.payload.city' });
    } catch {
      issues.push({ code: 'NEXT_DATA_PARSE_ERROR', locator: 'script#__NEXT_DATA__' });
    }
  }
  return {
    authoritativePaths: { nextData, productBase: productBasePresent, city: cityPresent },
    selectedDiagnostics: { productId, selectedCityId, selectedCityName, productPriceCurrentPresent, regionStatus },
    issues,
  };
};
