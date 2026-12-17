// This fixed set is independently reviewed for on-demand use. Do not derive
// permission from expanded-candidates.json or the scheduled roster.
export const TVPASSPORT_REVIEWED_CHANNELS = Object.freeze({
  "3ABNEnglish.us@SD": "three-angels-broadcasting-network/19066",
  "AMP2.us@SD": "amp2/13283",
  "CNNInternational.us@NorthAmerica": "cnn-international-north-america/3008",
  "CP24.ca@SD": "cp24-cablepulse-24/321",
  "CPACEnglish.ca@SD": "cpac-ottawa/127",
  "Charge.us@SD": "charge/15228",
  "Comet.us@SD": "comet-tv/16811",
  "CottageLife.ca@SD": "cottage-life/455",
  "ESTV.us@SD": "estv-hd/18805",
  "EWTN.us@English": "ewtn-usa/620",
  "FoxDeportes.us@SD": "fox-deportes-hd/10502",
  "HSN2.us@SD": "hsn-2/13495",
  "HopeChannelNorthAmerica.us@SD": "hope-channel/6827",
  "KNXVTV611.us@HD": "abc-knxv-phoenix-az-hd/5721",
  "LegislativeAssemblyofOntario.ca@SD": "ontario-legislature/417",
  "MSG.us@SD": "msg-madison-square-gardens-hd/4695",
  "MTVLive.us@SD": "mtv-live-hd/6081",
  "OnTV4U.us@SD": "ontv4u/13142",
  "OneAmericaNewsNetwork.us@SD": "one-america-news-network/12614",
  "OutdoorChannel.us@HD": "outdoor-channel-us-hd/4638",
  "PBSKids.us@SD": "pbs-kids-247/31867",
  "PositivTV.us@SD": "positiv/4456",
  "Revolt.us@SD": "revolt-tv/11301",
  "ShopLC.us@SD": "shop-lc/36273",
  "TSN4.ca@SD": "tsn4/279",
  "TheNest.us@SD": "the-nest/14118",
  "WPLG101.us@HD": "abc-wplg-miami-fl-hd/5722",
  "WildTV.ca@SD": "wild-tv/2976",
  "WorldChannel.us@SD": "pbs-world/10214",
  "YesNetwork.us@SD": "yes-network/1953",
  "beINSportsUSA.us@SD": "bein-sport-usa-hd/10854"
});

export function isReviewedTVPassportDemandKey(publicKey) {
  return typeof publicKey === "string" && Object.hasOwn(TVPASSPORT_REVIEWED_CHANNELS, publicKey);
}
