"use strict";
const {getChatStatus}=require("../services/chatService");
module.exports=function handler(req,res){
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET, OPTIONS");
  if(req.method==="OPTIONS") return res.status(200).end();
  if(req.method!=="GET") return res.status(405).end();
  return res.status(200).json(getChatStatus());
};
